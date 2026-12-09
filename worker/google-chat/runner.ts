import { markdownToText } from "../../shared/markdown";
import type { GoogleChatEventKind } from "../../shared/types";
import type { Env } from "../env";
import {
  applyRetry,
  buildChatMessage,
  classifyChatResponse,
  DRAIN_BUDGET_MS,
  MAX_WAIT_MS,
  mergePending,
  nextRetryAt,
  paceDecision,
  removeSentEvents,
  SEND_INTERVAL_MS,
  summarizeEvents,
  validateWebhookUrl,
  webhookSpaceId,
  type ChatEvent,
  type PendingChat,
} from "./batch";
import { batchWindowMs, chatStatusLabel, postChatMessage, testOriginFor } from "./send";
import type { WebhookRow } from "./settings";

const PREFIX = "gchat:issue:";
const PACE_PREFIX = "gchat:pace:";
const RATE_LIMIT_COOLDOWN_MS = 30_000;
type Queue = Map<string, PendingChat>;
type DbHelpers = typeof import("../db");

interface IssueDetails {
  number: number;
  title: string;
  assignee_id: string | null;
  state_name: string | null;
  team_name: string;
  team_key: string;
  workspace_key: string;
}

export class GoogleChatRunner {
  private drainChain: Promise<void> = Promise.resolve();
  private stateChain: Promise<void> = Promise.resolve();

  constructor(
    private storage: DurableObjectStorage,
    private env: Env,
    private signal: () => Promise<void>,
  ) {}

  async handle(request: Request): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (path !== "/gchat/mark" || request.method !== "POST") return null;
    const { workspaceId, items } = await request.json<{
      workspaceId: string;
      items: { teamId: string; issueId: string; events: ChatEvent[] }[];
    }>();
    const opts = { windowMs: batchWindowMs(this.env), maxWaitMs: MAX_WAIT_MS };
    await this.changeState(async () => {
      for (const item of items) {
        const key = PREFIX + item.issueId;
        const existing = await this.storage.get<PendingChat>(key);
        // 課題が別チームへ移ったときは、移動前の通知先に向けた印を引き継がない。
        const previous = existing?.teamId === item.teamId && existing.workspaceId === workspaceId ? existing : null;
        await this.storage.put(key, mergePending(previous, { workspaceId, ...item }, Date.now(), opts, crypto.randomUUID()));
      }
    });
    await this.signal();
    return Response.json({ ok: true });
  }

  async nextAt(): Promise<number | null> {
    const items = await this.storage.list<PendingChat>({ prefix: PREFIX });
    let nextAt: number | null = null;
    for (const item of items.values()) {
      if (nextAt === null || item.nextAt < nextAt) nextAt = item.nextAt;
    }
    return nextAt;
  }

  alarm(): Promise<void> {
    const run = this.drainChain.then(() => this.drain());
    this.drainChain = run.catch(() => {});
    return run;
  }

  private async drain(): Promise<void> {
    const started = Date.now();
    const items = await this.storage.list<PendingChat>({ prefix: PREFIX });
    const now = Date.now();
    const due = [...items].filter(([, item]) => item.nextAt <= now)
      .sort(([, a], [, b]) => a.nextAt - b.nextAt || a.firstAt - b.firstAt)
      .slice(0, 50);
    if (!due.length) return;

    const db = await import("../db");
    let migrated: Promise<void> | undefined;
    for (const [key, item] of due) {
      // 未処理の通知は期限を過ぎたまま残るため、次のアラームですぐに処理される。
      if (Date.now() - started >= DRAIN_BUDGET_MS) break;
      try {
        await (migrated ??= db.ensureMigrated(this.env.DB));
        await this.processOne(db, key, item, items);
      } catch (e) {
        console.error("Google Chat の通知処理に失敗しました", e instanceof Error ? e.name : "Error");
        await this.finish(key, item, nextRetryAt(item.attempts, Date.now()));
      }
    }
  }

  private async processOne(db: DbHelpers, key: string, item: PendingChat, items: Queue): Promise<void> {
    if (!(await this.isCurrent(key, item))) return;
    const { workspaceId, teamId, issueId } = item;
    const issue = await db.first<IssueDetails>(
      this.env.DB,
      `SELECT i.number, i.title, i.assignee_id, s.name AS state_name, t.name AS team_name,
              t.key AS team_key, w.url_key AS workspace_key
       FROM issues i
       JOIN teams t ON t.id = i.team_id AND t.workspace_id = i.workspace_id
       JOIN workspaces w ON w.id = i.workspace_id
       LEFT JOIN workflow_states s ON s.id = i.state_id AND s.workspace_id = i.workspace_id
       WHERE i.id = ? AND i.workspace_id = ? AND i.team_id = ?`,
      issueId, workspaceId, teamId,
    );
    if (!issue) return this.finish(key, item);

    const summaries = await this.loadSummaries(db, item, issue.assignee_id);
    // 送信の直前に、登録の削除や通知する出来事の変更を反映する。
    const hook = await db.first<WebhookRow>(
      this.env.DB, "SELECT * FROM google_chat_webhooks WHERE workspace_id = ? AND team_id = ?", workspaceId, teamId,
    );
    if (!hook || hook.disabled_at !== null) return this.finish(key, item);
    const enabled = JSON.parse(hook.events) as GoogleChatEventKind[];
    const events = summaries.events.filter((event) => enabled.includes(event.kind));
    if (!events.length) return this.finish(key, item);

    const url = validateWebhookUrl(hook.url, testOriginFor(this.env));
    const spaceId = url ? webhookSpaceId(url) : null;
    const paceKey = spaceId ? PACE_PREFIX + spaceId : null;
    if (paceKey) {
      const nextAllowedAt = await this.storage.get<number>(paceKey);
      const waitUntil = paceDecision(nextAllowedAt ?? null, Date.now());
      if (waitUntil !== null) {
        return this.changeState(async () => {
          if (await this.isCurrent(key, item)) await this.storage.put(key, { ...item, nextAt: waitUntil });
        });
      }
    }
    if (!(await this.isCurrent(key, item))) return;

    let status: number | null = 400;
    if (url && paceKey) {
      const identifier = issue.team_key + "-" + issue.number;
      const message = buildChatMessage({
        identifier,
        title: issue.title,
        teamName: issue.team_name,
        stateName: issue.state_name ?? "不明",
        assigneeName: issue.assignee_id ? summaries.names.get(issue.assignee_id) ?? "不明" : null,
        lines: summarizeEvents(events),
        omittedBefore: item.dropped,
        issueUrl: hook.app_origin + "/" + issue.workspace_key + "/issue/" + identifier,
        threadKey: issueId,
      });
      const nextAllowedAt = Date.now() + SEND_INTERVAL_MS;
      const sending = postChatMessage(url, message);
      await this.storage.put(paceKey, nextAllowedAt);
      ({ status } = await sending);
      if (status === 429) {
        await this.storage.put(paceKey, Math.max(nextAllowedAt, Date.now() + RATE_LIMIT_COOLDOWN_MS));
      }
    }
    const now = Date.now();
    const result = classifyChatResponse(status);
    if (result === "ok") {
      await this.finishSent(key, item);
      await db.run(
        this.env.DB,
        `UPDATE google_chat_webhooks SET last_sent_at = ?, last_error = NULL, last_error_at = NULL
         WHERE id = ? AND url = ? AND disabled_at IS NULL`,
        now, hook.id, hook.url,
      );
      return;
    }

    const label = chatStatusLabel(status);
    if (result === "retry") {
      const retryAt = nextRetryAt(item.attempts, now);
      if (retryAt === null && await this.isCurrent(key, item)) {
        await db.run(
          this.env.DB, "UPDATE google_chat_webhooks SET last_error = ?, last_error_at = ? WHERE id = ? AND url = ?",
          "Google Chat に送れませんでした（" + label + "）", now, hook.id, hook.url,
        );
      }
      return this.finish(key, item, retryAt);
    }

    const updated = await db.first<{ id: string }>(
      this.env.DB,
      `UPDATE google_chat_webhooks SET disabled_at = ?, last_error = ?, last_error_at = ?
       WHERE id = ? AND url = ? RETURNING id`,
      now, "Webhook URL が無効です（" + label + "）。", now, hook.id, hook.url,
    );
    if (updated) {
      for (const [otherKey, other] of items) {
        if (otherKey !== key && other.workspaceId === workspaceId && other.teamId === teamId) {
          await this.finish(otherKey, other);
        }
      }
    }
    await this.finish(key, item);
  }

  private async loadSummaries(db: DbHelpers, item: PendingChat, assigneeId: string | null) {
    const userIds = new Set(item.events.map((event) => event.actorId));
    const stateIds = new Set<string>();
    const commentIds = new Set<string>();
    if (assigneeId) userIds.add(assigneeId);
    for (const { kind, data } of item.events) {
      if (kind === "comment" && typeof data.commentId === "string") commentIds.add(data.commentId);
      if (kind === "state" || kind === "assignee") {
        const ids = kind === "state" ? stateIds : userIds;
        if (typeof data.from === "string") ids.add(data.from);
        if (typeof data.to === "string") ids.add(data.to);
      }
    }
    const [users, states, comments] = await Promise.all([
      db.all<{ id: string; name: string }>(
        this.env.DB, "SELECT id, name FROM users WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify([...userIds]),
      ),
      stateIds.size ? db.all<{ id: string; name: string }>(
        this.env.DB, "SELECT id, name FROM workflow_states WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?))",
        item.workspaceId, JSON.stringify([...stateIds]),
      ) : [],
      commentIds.size ? db.all<{ id: string; body: string; github_author: string | null }>(
        this.env.DB,
        "SELECT id, body, github_author FROM comments WHERE workspace_id = ? AND issue_id = ? AND id IN (SELECT value FROM json_each(?))",
        item.workspaceId, item.issueId, JSON.stringify([...commentIds]),
      ) : [],
    ]);
    const names = new Map(users.map((row) => [row.id, row.name]));
    const stateNames = new Map(states.map((row) => [row.id, row.name]));
    const commentRows = new Map(comments.map((row) => [row.id, row]));
    const events = item.events.map(({ kind, data, actorId, via }) => {
      const labels = kind === "state" ? stateNames : names;
      const labelFor = (id: unknown) => typeof id === "string" ? labels.get(id) ?? "不明" : null;
      const comment = typeof data.commentId === "string" ? commentRows.get(data.commentId) : undefined;
      return {
        kind,
        actorName: comment?.github_author ?? names.get(actorId) ?? "不明なユーザー",
        via,
        from: labelFor(data.from),
        to: labelFor(data.to),
        comment: comment ? markdownToText(comment.body) : null,
      };
    });
    return { names, events };
  }

  private async isCurrent(key: string, item: PendingChat): Promise<boolean> {
    const current = await this.storage.get<PendingChat>(key);
    return current?.token === item.token;
  }

  private finishSent(key: string, item: PendingChat): Promise<void> {
    return this.changeState(async () => {
      const current = await this.storage.get<PendingChat>(key);
      if (!current || current.teamId !== item.teamId || current.workspaceId !== item.workspaceId) return;
      const remaining = current.token === item.token ? null : removeSentEvents(current, item.events, item.dropped);
      if (remaining) await this.storage.put(key, remaining);
      else await this.storage.delete(key);
    });
  }

  // 送信の間も印を付けられる。書き込みと token の比較は同じ順番待ちに並べる。
  // retryAt の省略は通常の取り消し、null は再試行の打ち切りを表す。
  private finish(key: string, item: PendingChat, retryAt?: number | null): Promise<void> {
    return this.changeState(async () => {
      const current = await this.storage.get<PendingChat>(key);
      if (!current || current.teamId !== item.teamId || current.workspaceId !== item.workspaceId) return;
      if (retryAt === undefined && current.token !== item.token) return;
      const remaining = retryAt === undefined ? null : applyRetry(current, item, retryAt);
      if (remaining) await this.storage.put(key, remaining);
      else await this.storage.delete(key);
    });
  }

  private changeState(fn: () => Promise<void>): Promise<void> {
    const run = this.stateChain.then(fn);
    this.stateChain = run.catch(() => {});
    return run;
  }
}
