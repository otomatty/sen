// ブラウザ内デモからも読み込まれるので、cloudflare:workers や Node の API は使わない。

import type { Activity, GoogleChatEventKind } from "../../shared/types";
import type { Env, WorkspaceRow } from "../env";
import type { Change } from "../sync";
import type { ChatEvent } from "./batch";

export async function scheduleGoogleChat(env: Env, ws: WorkspaceRow, changes: Change[]): Promise<void> {
  try {
    if (!env.REALTIME) return;
    const activities = changes.filter((ch) => ch.entity === "activity" && ch.op === "upsert" && ch.data != null);
    const commentIds = changes.filter((ch) => ch.entity === "comment" && ch.op === "upsert").map((ch) => ch.entityId);
    if (!activities.length && !commentIds.length) return;

    // 読み込んだだけで移行 SQL まで進まないよう、db.ts は処理するときだけ読む。
    const { all } = await import("../db");
    const byIssue = new Map<string, ChatEvent[]>();
    const add = (issueId: string, event: ChatEvent) => {
      const events = byIssue.get(issueId);
      if (events) events.push(event);
      else byIssue.set(issueId, [event]);
    };
    for (const change of activities) {
      const { issueId, actorId, type, data, createdAt, via } = change.data as Activity;
      const kind = eventKind(type, data);
      if (kind) add(issueId, { kind, actorId, via: via ?? null, at: createdAt, data });
    }
    if (commentIds.length) {
      const now = Date.now();
      const comments = await all<{ id: string; issue_id: string; user_id: string; created_at: number; via: string | null }>(
        env.DB,
        `SELECT id, issue_id, user_id, created_at, via FROM comments
         WHERE workspace_id = ? AND edited_at IS NULL AND created_at BETWEEN ? AND ?
           AND id IN (SELECT value FROM json_each(?))`,
        ws.id, now - 60_000, now, JSON.stringify(commentIds),
      );
      for (const row of comments) {
        add(row.issue_id, { kind: "comment", actorId: row.user_id, via: row.via, at: row.created_at, data: { commentId: row.id } });
      }
    }
    if (!byIssue.size) return;

    const issues = await all<{ id: string; team_id: string; priority: number; events: string }>(
      env.DB,
      `SELECT i.id, i.team_id, i.priority, h.events
       FROM issues i JOIN google_chat_webhooks h ON h.team_id = i.team_id AND h.workspace_id = i.workspace_id
       WHERE i.workspace_id = ? AND h.disabled_at IS NULL AND i.id IN (SELECT value FROM json_each(?))`,
      ws.id, JSON.stringify([...byIssue.keys()]),
    );
    const items = issues.flatMap((issue) => {
      const enabled = JSON.parse(issue.events) as GoogleChatEventKind[];
      const events = (byIssue.get(issue.id) ?? []).flatMap((event): ChatEvent[] =>
        event.kind === "created" && issue.priority === 1 ? [event, { ...event, kind: "urgent" }] : [event],
      ).filter((event) => enabled.includes(event.kind));
      events.sort((a, b) => a.at - b.at);
      return events.length ? [{ teamId: issue.team_id, issueId: issue.id, events }] : [];
    });
    if (!items.length) return;

    const response = await env.REALTIME.get(env.REALTIME.idFromName(ws.id)).fetch("https://realtime/gchat/mark", {
      method: "POST",
      body: JSON.stringify({ workspaceId: ws.id, items }),
    });
    if (!response.ok) throw new Error();
  } catch (e) {
    console.error("google chat schedule failed", e instanceof Error ? e.name : "Error");
  }
}

function eventKind(type: Activity["type"], data: Activity["data"]): GoogleChatEventKind | null {
  if (type === "created" || type === "state" || type === "assignee") return type;
  return type === "priority" && data.to === 1 ? "urgent" : null;
}
