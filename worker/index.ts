import { DurableObject } from "cloudflare:workers";
import { addDays, todayYmd } from "../shared/dates";
import { createApp } from "./app";
import { AUDIT_RETENTION_MS } from "./audit";
import { CLEANUP_CRON, runDueCleanupJobs } from "./cleanup-jobs";
import { all, ensureMigrated, run } from "./db";
import type { Env } from "./env";
import { handleWellKnown } from "./oauth/metadata";
import { cleanupOAuth } from "./oauth/grants";
import { expireGitHubCredentials } from "./github/connection";
import { requestGitHubReconcile } from "./github/issues";
import { GitHubSyncRunner } from "./github/runner";
import { GoogleChatRunner } from "./google-chat/runner";

const app = createApp();

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/.well-known/")) return handleWellKnown(request, env);
    if (url.pathname.startsWith("/api/")) return app.fetch(request, env, ctx);
    // API とディスカバリー以外は静的アセット（SPA）。通常は Static Assets が直接返す。
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response("Not found", { status: 404 });
  },

  /** 毎日の掃除：古い同期ログ・OAuth データ・API トークン・セッション・招待・AI 利用回数に加え、1 年より古い監査ログと保存期限を過ぎた削除済みユーザーの台帳を削除する */
  async scheduled(event, env) {
    await ensureMigrated(env.DB);
    await runDueCleanupJobs(env).catch((e) => console.error("cleanup jobs could not run", e));
    if (event.cron === CLEANUP_CRON) return;
    const cutoff = Date.now() - 30 * 86_400_000;
    const rows = await all<{ workspace_id: string; m: number }>(
      env.DB,
      "SELECT workspace_id, MAX(id) AS m FROM sync_log WHERE created_at < ? GROUP BY workspace_id",
      cutoff,
    );
    for (const r of rows) {
      await run(
        env.DB,
        `INSERT INTO sync_meta (workspace_id, pruned_before) VALUES (?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET pruned_before = excluded.pruned_before`,
        r.workspace_id,
        r.m,
      );
      await run(env.DB, "DELETE FROM sync_log WHERE workspace_id = ? AND id <= ?", r.workspace_id, r.m);
    }
    // 期限が切れてから 30 日以上たった API トークン（無期限のものは残す）
    await run(env.DB, "DELETE FROM api_tokens WHERE expires_at IS NOT NULL AND expires_at < ?", cutoff);
    // Better Auth は日時を ISO 8601 の文字列で保存するので、文字列のまま比べられる
    const now = new Date().toISOString();
    await run(env.DB, "DELETE FROM auth_sessions WHERE expires_at < ?", now);
    await run(env.DB, "DELETE FROM auth_verifications WHERE expires_at < ?", now);
    // 期限から 30 日以上たった未承諾の招待と、取り消してから 30 日以上たった招待。
    // 承諾済みは「誰が誰を招待したか」の記録として残す
    await run(env.DB, "DELETE FROM invitations WHERE accepted_at IS NULL AND expires_at < ?", cutoff);
    await run(
      env.DB,
      "DELETE FROM invitations WHERE accepted_at IS NULL AND revoked_at IS NOT NULL AND revoked_at < ?",
      cutoff,
    );
    // 7日より前の利用回数（日本時間の日付。YYYY-MM-DD なので文字列の比較で足りる）
    await run(env.DB, "DELETE FROM assistant_usage WHERE day < ?", addDays(todayYmd(), -7));
    try {
      const auditNow = Date.now();
      await run(env.DB, "DELETE FROM audit_logs WHERE created_at < ?", auditNow - AUDIT_RETENTION_MS);
      await run(env.DB, "DELETE FROM deleted_users WHERE purge_after <= ?", auditNow);
    } catch (e) {
      console.error("audit cleanup failed", e instanceof Error ? e.name : "error");
    }
    try {
      await cleanupOAuth(env.DB, Date.now());
    } catch (e) {
      console.error("oauth cleanup failed", e instanceof Error ? e.name : "error");
    }
    // Webhook の重複除け。7 日より古い行を消す。失敗しても、下の突き合わせは頼む。
    try {
      await run(env.DB, "DELETE FROM github_deliveries WHERE received_at < ?", Date.now() - 7 * 86_400_000);
    } catch (e) {
      console.error("github delivery cleanup failed", e instanceof Error ? e.name : "error");
    }
    // 管理者が入れた期限を過ぎた GitHub のトークンを、期限切れにする。突き合わせの前に行い、期限切れの接続には頼まない
    try {
      await expireGitHubCredentials(env);
    } catch (e) {
      console.error("github credential expiry failed", e instanceof Error ? e.name : "error");
    }
    try {
      await requestGitHubReconcile(env);
    } catch (e) {
      console.error("github reconcile failed", e instanceof Error ? e.name : "error");
    }
  },
} satisfies ExportedHandler<Env>;

/**
 * ワークスペースごとのリアルタイム通知。
 * 変更内容そのものは送らず「新しい syncId がある」ことだけを知らせ、
 * クライアントは /api/sync で差分を取りに行く（Linear の同期エンジンと同じ考え方）。
 * Hibernation API を使うので、接続が待機中の間は課金されない。
 */
export class WorkspaceRealtime extends DurableObject<Env> {
  private github: GitHubSyncRunner;
  private chat: GoogleChatRunner;
  private alarmChain: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const signal = () => this.syncAlarm();
    this.github = new GitHubSyncRunner(ctx.storage, env, signal);
    this.chat = new GoogleChatRunner(ctx.storage, env, signal);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const github = await this.github.handle(request);
    if (github) return github;
    const chat = await this.chat.handle(request);
    if (chat) return chat;
    const url = new URL(request.url);
    if (url.pathname === "/notify" && request.method === "POST") {
      const { lastSyncId } = (await request.json()) as { lastSyncId: number };
      const msg = JSON.stringify({ type: "sync", lastSyncId });
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(msg);
        } catch {
          // 切断済みのソケットは無視
        }
      }
      return new Response("ok");
    }
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].send(JSON.stringify({ type: "hello", connections: this.ctx.getWebSockets().length }));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return new Response("Not found", { status: 404 });
  }

  /**
   * GitHub または Google Chat の順番待ちの時刻になると呼ばれる。
   * 以前のスプレッドシート連携が残した状態（キー "sheets"）があれば消す。シートの次の予約はしない。
   * それぞれの順番待ちを処理し、次のアラームを早い方の時刻に合わせる。
   */
  async alarm() {
    await this.ctx.storage.delete("sheets");
    await Promise.all([
      this.github.alarm().catch((e) => {
        console.error("GitHub のアラーム処理に失敗しました", e instanceof Error ? e.name : "Error");
      }),
      this.chat.alarm().catch((e) => {
        console.error("Google Chat のアラーム処理に失敗しました", e instanceof Error ? e.name : "Error");
      }),
    ]);
    await this.syncAlarm();
  }

  /** 順番待ちのいちばん早い時刻にアラームを合わせる */
  private syncAlarm(): Promise<void> {
    const run = this.alarmChain.then(() => this.writeAlarm(), () => this.writeAlarm());
    this.alarmChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async writeAlarm(): Promise<void> {
    const [github, chat] = await Promise.all([this.github.nextAt(), this.chat.nextAt()]);
    const next = github == null ? chat : chat == null ? github : Math.min(github, chat);
    if (next == null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(next);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (message === "ping") ws.send("pong");
  }

  async webSocketClose(ws: WebSocket, code: number) {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
    } catch {
      // noop
    }
  }
}
