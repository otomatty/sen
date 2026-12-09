import type { GoogleChatEventKind } from "../../shared/types";

export const BATCH_WINDOW_MS = 30_000;
export const MAX_WAIT_MS = 120_000;
export const RETRY_MS = [30_000, 2 * 60_000, 10 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
export const MAX_MESSAGE_BYTES = 24_000;
export const SEND_INTERVAL_MS = 1_100;
// 1 回のアラームで送信を開始できる時間の上限。
export const DRAIN_BUDGET_MS = 15_000;
const MAX_PENDING_EVENTS = 50;
const WEBHOOK_PATH = /^\/v1\/spaces\/([^/]+)\/messages$/;

export function paceDecision(nextAllowedAt: number | null, now: number): number | null {
  return nextAllowedAt !== null && nextAllowedAt > now ? nextAllowedAt : null;
}

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

export function webhookSpaceId(raw: string): string | null {
  return parseUrl(raw)?.pathname.match(WEBHOOK_PATH)?.[1] ?? null;
}

export function validateWebhookUrl(raw: string, testOrigin?: string | null): string | null {
  if (raw.length > 2_000) return null;
  const url = parseUrl(raw.trim());
  if (!url || url.username || url.password) return null;
  const allowedTestOrigin = testOrigin ? parseUrl(testOrigin)?.origin : null;
  const allowedTestUrl = (url.protocol === "http:" || url.protocol === "https:") && url.origin === allowedTestOrigin;
  if (url.origin !== "https://chat.googleapis.com" && !allowedTestUrl) return null;
  if (!WEBHOOK_PATH.test(url.pathname)) return null;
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
  dropped?: number;
};

export function mergePending(
  existing: PendingChat | null,
  incoming: ChatBatch,
  now: number,
  opts: { windowMs: number; maxWaitMs: number },
  token: string,
): PendingChat {
  const firstAt = existing?.firstAt ?? now;
  const events = [...(existing?.events ?? []), ...incoming.events];
  const dropped = (existing?.dropped ?? 0) + Math.max(0, events.length - MAX_PENDING_EVENTS);
  return {
    ...incoming,
    events: events.slice(-MAX_PENDING_EVENTS),
    dropped,
    firstAt,
    nextAt: existing && existing.attempts > 0
      ? existing.nextAt
      : Math.min(firstAt + opts.maxWaitMs, now + opts.windowMs),
    attempts: existing?.attempts ?? 0,
    token,
  };
}

export function removeSentEvents(current: PendingChat, sent: ChatEvent[], sentDropped = 0): PendingChat | null {
  const droppedSinceSend = Math.max(0, (current.dropped ?? 0) - sentDropped);
  // 送信中に上限からあふれた先頭の出来事は、送信済みの分からも取り除く。
  const evictedSent = Math.min(sent.length, droppedSinceSend);
  const counts = new Map<string, number>();
  for (const event of sent.slice(evictedSent)) {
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
  return events.length ? { ...current, events, attempts: 0, dropped: droppedSinceSend - evictedSent } : null;
}

export function applyRetry(current: PendingChat, failed: PendingChat, retryAt: number | null): PendingChat | null {
  const sameToken = current.token === failed.token;
  if (retryAt === null) return sameToken ? null : removeSentEvents(current, failed.events, failed.dropped);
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
  return Array.from(text).slice(0, length).join("");
}

export function summarizeEvents(events: ResolvedChatEvent[]): string[] {
  return events.map(({ kind, actorName, via, from, to, comment }) => {
    const actor = via ? actorName + "（" + via + " 経由）" : actorName;
    switch (kind) {
      case "created": return actor + " が課題を作成";
      case "state": return actor + " がステータスを「" + (from ?? UNKNOWN_STATE) + "」→「" + (to ?? UNKNOWN_STATE) + "」に変更";
      case "assignee": return actor + " が担当者を「" + (from ?? UNASSIGNED) + "」→「" + (to ?? UNASSIGNED) + "」に変更";
      case "comment": return comment == null ? actor + " がコメント" : actor + " がコメント：" + truncate(oneLine(comment), 140);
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
  omittedBefore?: number;
  issueUrl: string;
  threadKey: string;
}) {
  const title = input.identifier + " " + truncate(oneLine(input.title), 200);
  const subtitle = truncate(input.teamName, 100);
  const stateText = escapeChatHtml(truncate(input.stateName, 100));
  const assigneeText = escapeChatHtml(truncate(input.assigneeName ?? UNASSIGNED, 100));
  const omittedBefore = input.omittedBefore ?? 0;
  const otherChanges = Math.max(0, input.lines.length - 1) + omittedBefore;
  const remaining = otherChanges > 0 ? `（ほか ${otherChanges} 件）` : "";
  const encoder = new TextEncoder();

  function render(lines: string[], includeLink = true) {
    const firstLine = lines.length ? "：" + oneLine(lines[0]) : "";
    const omitted = input.lines.length - lines.length + omittedBefore;
    const paragraph = lines.map(escapeChatHtml);
    if (omitted) paragraph.push(`ほか ${omitted} 件の変更`);
    const widgets = [
      { decoratedText: { topLabel: "ステータス", text: stateText } },
      { decoratedText: { topLabel: "担当者", text: assigneeText } },
      { textParagraph: { text: paragraph.join("<br>") } },
      { buttonList: { buttons: [{ text: "Sen で開く", onClick: { openLink: { url: input.issueUrl } } }] } },
    ];
    if (!includeLink) widgets.pop();
    return {
      text: oneLine(title) + firstLine + remaining,
      thread: { threadKey: input.threadKey },
      cardsV2: [{
        cardId: input.threadKey,
        card: {
          header: { title, subtitle },
          sections: [{ widgets }],
        },
      }],
    };
  }

  function fits(message: ReturnType<typeof render>) {
    return encoder.encode(JSON.stringify(message)).length <= MAX_MESSAGE_BYTES;
  }

  // 短い本文でもリンクが収まらない場合だけ、ボタンを外して組み立て直す。
  for (const includeLink of [true, false]) {
    const lines = [...input.lines];
    let message = render(lines, includeLink);
    while (!fits(message) && lines.length > 1) {
      lines.pop();
      message = render(lines, includeLink);
    }
    if (fits(message)) return message;
    if (!lines.length) continue;

    let best = render(["…"], includeLink);
    if (!fits(best)) continue;

    // 省略記号を付けた先頭行で、バイト数に収まる最長の接頭部分を探す。
    const characters = Array.from(lines[0]);
    let low = 1;
    let high = characters.length - 1;
    while (low <= high) {
      const length = Math.floor((low + high) / 2);
      const candidate = render([characters.slice(0, length).join("") + "…"], includeLink);
      if (fits(candidate)) {
        best = candidate;
        low = length + 1;
      } else {
        high = length - 1;
      }
    }
    return best;
  }

  throw new RangeError("Google Chat のメッセージが上限を超えています");
}
