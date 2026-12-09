import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { GOOGLE_CHAT_EVENTS } from "../../shared/constants";
import type { GoogleChatEventKind, GoogleChatHook, GoogleChatListResponse, GoogleChatSaveRequest } from "../../shared/types";
import { all, first, run } from "../db";
import type { AppEnv } from "../env";
import { publicOrigin } from "../tokens";
import { classifyChatResponse, escapeChatHtml, maskWebhookUrl, validateWebhookUrl } from "./batch";
import { chatStatusLabel, postChatMessage, testOriginFor } from "./send";

export interface WebhookRow {
  id: string;
  team_id: string;
  url: string;
  events: string;
  app_origin: string;
  last_sent_at: number | null;
  last_error: string | null;
  last_error_at: number | null;
  disabled_at: number | null;
  updated_at: number;
}

const INVALID_URL = "Google Chat の Webhook URL を入力してください（https://chat.googleapis.com/v1/spaces/… の形）";
const DEFAULT_EVENTS = JSON.stringify(GOOGLE_CHAT_EVENTS.filter((event) => event.defaultEnabled).map((event) => event.kind));

function toHook(row: WebhookRow): GoogleChatHook {
  return {
    teamId: row.team_id,
    urlTail: maskWebhookUrl(row.url),
    events: JSON.parse(row.events) as GoogleChatEventKind[],
    lastSentAt: row.last_sent_at,
    lastError: row.last_error,
    lastErrorAt: row.last_error_at,
    disabled: row.disabled_at !== null,
    updatedAt: row.updated_at,
  };
}

function err(c: Context<AppEnv>, message: string, status = 400) {
  return c.json({ error: message }, status as 400);
}

export function googleChatSettings(requireUser: MiddlewareHandler<AppEnv>, requireWorkspace: MiddlewareHandler<AppEnv>) {
  const app = new Hono<AppEnv>();
  app.onError((e, c) => {
    console.error("Google Chat の設定処理に失敗しました", e.name);
    return err(c, "サーバーでエラーが発生しました", 500);
  });
  app.use("*", requireUser, requireWorkspace, async (c, next) => {
    if (c.get("role") !== "admin") return err(c, "この操作には管理者権限が必要です", 403);
    await next();
  });

  app.get("/", async (c) => {
    const rows = await all<WebhookRow>(
      c.env.DB, "SELECT * FROM google_chat_webhooks WHERE workspace_id = ? ORDER BY created_at, team_id", c.get("workspace").id,
    );
    return c.json({ hooks: rows.map(toHook) } satisfies GoogleChatListResponse);
  });

  app.put("/:teamId", async (c) => {
    const db = c.env.DB;
    const workspaceId = c.get("workspace").id;
    const teamId = c.req.param("teamId");
    const team = await first<{ id: string }>(db, "SELECT id FROM teams WHERE id = ? AND workspace_id = ?", teamId, workspaceId);
    if (!team) return err(c, "チームが見つかりません", 404);

    const body = await c.req.json<GoogleChatSaveRequest>().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return err(c, "設定の形式が不正です");
    let url: string | null = null;
    if (body.url !== undefined) {
      url = typeof body.url === "string" ? validateWebhookUrl(body.url, testOriginFor(c.env)) : null;
      if (!url) return err(c, INVALID_URL);
    }
    let events: string | null = null;
    if (body.events !== undefined) {
      if (!Array.isArray(body.events) || !body.events.every((kind) => GOOGLE_CHAT_EVENTS.some((event) => event.kind === kind))) {
        return err(c, "通知する出来事の指定が不正です");
      }
      events = JSON.stringify([...new Set(body.events)]);
    }

    const origin = publicOrigin(c);
    const now = Date.now();
    const row = url
      ? await first<WebhookRow>(
        db,
        `INSERT INTO google_chat_webhooks (id, workspace_id, team_id, url, events, app_origin, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, COALESCE(?, ?), ?, ?, ?, ?)
         ON CONFLICT(team_id) DO UPDATE SET
           url = excluded.url, events = COALESCE(?, google_chat_webhooks.events),
           app_origin = excluded.app_origin, updated_at = excluded.updated_at,
           disabled_at = CASE WHEN google_chat_webhooks.url = excluded.url THEN google_chat_webhooks.disabled_at END,
           last_error = CASE WHEN google_chat_webhooks.url = excluded.url THEN google_chat_webhooks.last_error END,
           last_error_at = CASE WHEN google_chat_webhooks.url = excluded.url THEN google_chat_webhooks.last_error_at END
         WHERE google_chat_webhooks.workspace_id = excluded.workspace_id
         RETURNING *`,
        crypto.randomUUID(), workspaceId, teamId, url, events, DEFAULT_EVENTS, origin, c.get("user").id, now, now, events,
      )
      : await first<WebhookRow>(
        db,
        `UPDATE google_chat_webhooks SET events = COALESCE(?, events), app_origin = ?, updated_at = ?
         WHERE workspace_id = ? AND team_id = ? RETURNING *`,
        events, origin, now, workspaceId, teamId,
      );
    if (!row) return url ? err(c, INVALID_URL) : err(c, "Google Chat 連携が登録されていません", 404);
    return c.json({ hook: toHook(row) });
  });

  app.post("/:teamId/test", async (c) => {
    const db = c.env.DB;
    const ws = c.get("workspace");
    const row = await first<WebhookRow & { team_name: string }>(
      db,
      `SELECT h.*, t.name AS team_name FROM google_chat_webhooks h
       JOIN teams t ON t.id = h.team_id AND t.workspace_id = h.workspace_id
       WHERE h.workspace_id = ? AND h.team_id = ?`,
      ws.id, c.req.param("teamId"),
    );
    if (!row) return err(c, "Webhook URL が登録されていません", 404);

    const title = "Sen からのテスト送信";
    const teamName = row.team_name;
    const url = validateWebhookUrl(row.url, testOriginFor(c.env));
    const { status } = url ? await postChatMessage(url, {
      text: title,
      thread: { threadKey: "sen-test" },
      cardsV2: [{
        cardId: "sen-test",
        card: {
          header: { title, subtitle: teamName },
          sections: [{
            widgets: [
              { textParagraph: { text: "このスペースに " + escapeChatHtml(teamName) + " の課題の動きを知らせます。" } },
              { buttonList: { buttons: [{ text: "Sen を開く", onClick: { openLink: { url: publicOrigin(c) + "/" + ws.url_key } } }] } },
            ],
          }],
        },
      }],
    }) : { status: 400 };
    const result = classifyChatResponse(status);
    if (result === "ok") {
      // 送信中に URL が変更された場合は、新しい登録の状態を上書きしない。
      const updated = await first<WebhookRow>(
        db,
        `UPDATE google_chat_webhooks SET disabled_at = NULL, last_error = NULL, last_error_at = NULL
         WHERE id = ? AND url = ? RETURNING *`,
        row.id, row.url,
      );
      if (!updated) return err(c, "送信中に Webhook の設定が変更されました", 409);
      return c.json({ ok: true, hook: toHook(updated) });
    }

    const message = "テスト送信に失敗しました（" + chatStatusLabel(status) + "）";
    const now = Date.now();
    await run(
      db,
      `UPDATE google_chat_webhooks SET last_error = ?, last_error_at = ?, disabled_at = COALESCE(?, disabled_at)
       WHERE id = ? AND url = ?`,
      message, now, result === "disable" ? now : null, row.id, row.url,
    );
    return err(c, message, 502);
  });

  app.delete("/:teamId", async (c) => {
    await run(c.env.DB, "DELETE FROM google_chat_webhooks WHERE workspace_id = ? AND team_id = ?",
      c.get("workspace").id, c.req.param("teamId"));
    return c.json({ ok: true });
  });

  return app;
}
