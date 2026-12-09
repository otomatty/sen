import type { GoogleChatEventKind } from "../../shared/types";

export const BATCH_WINDOW_MS = 30_000;
export const MAX_WAIT_MS = 120_000;
export const RETRY_MS = [30_000, 2 * 60_000, 10 * 60_000, 60 * 60_000, 6 * 60 * 60_000];

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

export function validateWebhookUrl(raw: string, testOrigin?: string | null): string | null {
  if (raw.length > 2_000) return null;
  const url = parseUrl(raw.trim());
  if (!url || url.username || url.password) return null;
  const allowedTestOrigin = testOrigin ? parseUrl(testOrigin)?.origin : null;
  const allowedTestUrl = (url.protocol === "http:" || url.protocol === "https:") && url.origin === allowedTestOrigin;
  if (url.origin !== "https://chat.googleapis.com" && !allowedTestUrl) return null;
  if (!/^\/v1\/spaces\/[^/]+\/messages$/.test(url.pathname)) return null;
  if (!url.searchParams.get("key") || !url.searchParams.get("token")) return null;
  url.hash = "";
  return url.href.length <= 2_000 ? url.href : null;
}

export function maskWebhookUrl(url: string): string {
  const token = parseUrl(url)?.searchParams.get("token");
  return "…" + (token ?? url).slice(-6);
}

export type ChatEvent = {
  kind: GoogleChatEventKind;
  actorId: string;
  via: string | null;
  at: number;
  data: Record<string, unknown>;
};

type ChatBatch = {
  workspaceId: string;
  teamId: string;
  issueId: string;
  events: ChatEvent[];
};

export type PendingChat = ChatBatch & {
  firstAt: number;
  nextAt: number;
  attempts: number;
  token: string;
};

export function mergePending(
  existing: PendingChat | null,
  incoming: ChatBatch,
  now: number,
  opts: { windowMs: number; maxWaitMs: number },
  token: string,
): PendingChat {
  const firstAt = existing?.firstAt ?? now;
  return {
    ...incoming,
    events: [...(existing?.events ?? []), ...incoming.events].slice(-50),
    firstAt,
    nextAt: existing && existing.attempts > 0
      ? existing.nextAt
      : Math.min(firstAt + opts.maxWaitMs, now + opts.windowMs),
    attempts: existing?.attempts ?? 0,
    token,
  };
}

export function removeSentEvents(current: PendingChat, sent: ChatEvent[]): PendingChat | null {
  const counts = new Map<string, number>();
  for (const event of sent) {
    const key = JSON.stringify(event);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const events = current.events.filter((event) => {
    const key = JSON.stringify(event);
    const count = counts.get(key) ?? 0;
    if (count === 0) return true;
    counts.set(key, count - 1);
    return false;
  });
  return events.length ? { ...current, events, attempts: 0 } : null;
}

export function applyRetry(current: PendingChat, failed: PendingChat, retryAt: number | null): PendingChat | null {
  const sameToken = current.token === failed.token;
  if (retryAt === null) return sameToken ? null : removeSentEvents(current, failed.events);
  return {
    ...current,
    attempts: failed.attempts + 1,
    nextAt: sameToken ? retryAt : Math.max(current.nextAt, retryAt),
  };
}

export function classifyChatResponse(status: number | null): "ok" | "retry" | "disable" {
  if (status !== null && status >= 200 && status < 300) return "ok";
  if (status === 400 || status === 401 || status === 403 || status === 404 || status === 410) return "disable";
  return "retry";
}

export function nextRetryAt(attempts: number, now: number): number | null {
  const delay = RETRY_MS[attempts];
  return delay === undefined ? null : now + delay;
}

type ResolvedChatEvent = {
  kind: GoogleChatEventKind;
  actorName: string;
  via: string | null;
  from?: string | null;
  to?: string | null;
  comment?: string | null;
};

const UNASSIGNED = "未割り当て";
const UNKNOWN_STATE = "不明";

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncate(text: string, length: number): string {
  return Array.from(oneLine(text)).slice(0, length).join("");
}

export function summarizeEvents(events: ResolvedChatEvent[]): string[] {
  return events.map(({ kind, actorName, via, from, to, comment }) => {
    const actor = via ? actorName + "（" + via + " 経由）" : actorName;
    switch (kind) {
      case "created": return actor + " が課題を作成";
      case "state": return actor + " がステータスを「" + (from ?? UNKNOWN_STATE) + "」→「" + (to ?? UNKNOWN_STATE) + "」に変更";
      case "assignee": return actor + " が担当者を「" + (from ?? UNASSIGNED) + "」→「" + (to ?? UNASSIGNED) + "」に変更";
      case "comment": return comment == null ? actor + " がコメント" : actor + " がコメント：" + truncate(comment, 140);
      case "urgent": return actor + " が優先度を「緊急」に変更";
    }
  });
}

export function escapeChatHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function buildChatMessage(input: {
  identifier: string;
  title: string;
  teamName: string;
  stateName: string;
  assigneeName: string | null;
  lines: string[];
  issueUrl: string;
  threadKey: string;
}) {
  const title = input.identifier + " " + truncate(input.title, 200);
  const firstLine = input.lines.length ? "：" + oneLine(input.lines[0]) : "";
  const remaining = input.lines.length > 1 ? "（ほか " + (input.lines.length - 1) + " 件）" : "";
  return {
    text: oneLine(title) + firstLine + remaining,
    thread: { threadKey: input.threadKey },
    cardsV2: [{
      cardId: input.threadKey,
      card: {
        header: { title, subtitle: input.teamName },
        sections: [{
          widgets: [
            { decoratedText: { topLabel: "ステータス", text: escapeChatHtml(input.stateName) } },
            { decoratedText: { topLabel: "担当者", text: escapeChatHtml(input.assigneeName ?? UNASSIGNED) } },
            { textParagraph: { text: input.lines.map(escapeChatHtml).join("<br>") } },
            { buttonList: { buttons: [{ text: "Sen で開く", onClick: { openLink: { url: input.issueUrl } } }] } },
          ],
        }],
      },
    }],
  };
}
