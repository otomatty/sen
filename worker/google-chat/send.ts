import type { Env } from "../env";
import { BATCH_WINDOW_MS } from "./batch";

export async function postChatMessage(url: string, body: unknown): Promise<{ status: number | null }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const endpoint = new URL(url);
    endpoint.searchParams.set("messageReplyOption", "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD");
    const response = await fetch(endpoint.href, {
      method: "POST",
      headers: { "content-type": "application/json; charset=UTF-8" },
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: "manual",
    });
    return { status: response.status };
  } catch {
    return { status: null };
  } finally {
    clearTimeout(timeout);
  }
}

export function testOriginFor(env: Env): string | null {
  return env.DEV_TOOLS === "1" ? env.GOOGLE_CHAT_API_ORIGIN_FOR_TESTS?.trim() || null : null;
}

export function batchWindowMs(env: Env): number {
  const override = env.DEV_TOOLS === "1" ? env.GOOGLE_CHAT_BATCH_MS_FOR_TESTS?.trim() : null;
  const value = override ? Number(override) : NaN;
  return Number.isFinite(value) && value >= 0 ? value : BATCH_WINDOW_MS;
}

export function chatStatusLabel(status: number | null): string {
  return status === null ? "通信エラー" : "HTTP " + status;
}
