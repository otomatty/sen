import type { R2Bucket, SendEmail } from "@cloudflare/workers-types";
import type { Me, Role } from "../shared/types";

export interface RealtimeNotifier {
  notify(workspaceId: string, lastSyncId: number): Promise<void>;
}

export interface Env {
  DB: D1Database;
  /** 添付ファイルの保存先。無ければ添付を無効にする */
  FILES?: R2Bucket;
  REALTIME?: DurableObjectNamespace;
  ASSETS?: Fetcher;
  /** 招待メールの送信に使う（Cloudflare Email Service）。送信元のドメインを Email Sending に登録し、INVITE_EMAIL_FROM を設定したときだけ送る */
  EMAIL?: SendEmail;
  /** 招待メールの送信元アドレス（例: noreply@sen.example.com）。EMAIL と両方そろったときだけ送る */
  INVITE_EMAIL_FROM?: string;
  /** "1" のとき /api/dev/* を有効化（ローカル開発・動画収録・デモ用） */
  DEV_TOOLS?: string;
  /**
   * DEV_TOOLS が "1" のときだけ有効。
   * リフレッシュトークンの再送猶予（ミリ秒）。E2E 用の正の整数。本番では無視する。
   */
  OAUTH_REFRESH_GRACE_MS_FOR_TESTS?: string;
  /** "1" のとき Authorization: Bearer でのセッションを許可（ブラウザ内デモ用） */
  DEMO_MODE?: string;
  /** セッションの署名などに使う秘密の値（本番では必須。`wrangler secret put BETTER_AUTH_SECRET`） */
  BETTER_AUTH_SECRET?: string;
  /** 公開している URL（例: https://sen.example.com）。省略時はリクエストの URL から決める */
  BETTER_AUTH_URL?: string;
  /** Google Cloud の OAuth クライアント（ログインに使う） */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** GitHub 連携の対象ワークスペース（url_key。例: "ses"） */
  GITHUB_WORKSPACE?: string;
  /** 個人のアクセストークン。画面・ログ・同期ログには出さない */
  GITHUB_TOKEN?: string;
  /** Webhook の secret。画面・ログ・同期ログには出さない */
  GITHUB_WEBHOOK_SECRET?: string;
  /**
   * ワークスペースごとの GitHub トークンと Webhook の secret を D1 に暗号化して置くための鍵。base64 の 32 バイト
   * （`openssl rand -base64 32`、`wrangler secret put GITHUB_TOKEN_KEY`）。無ければ、画面からの接続の登録は 503 になる。ログや応答には出さない
   */
  GITHUB_TOKEN_KEY?: string;
  /** Sen の変更を GitHub に送るまでの待ち時間（ミリ秒）。省略時は 3000 */
  GITHUB_SYNC_DELAY_MS?: string;
  /**
   * DEV_TOOLS が "1" のときだけ有効。
   * 設定されていれば https://api.github.com の代わりにこのオリジンへ送る（E2E の模擬サーバー用）。本番では無視する。
   */
  GITHUB_API_ORIGIN_FOR_TESTS?: string;
  /**
   * DEV_TOOLS が "1" のときだけ有効。
   * Google Chat の Webhook URL として許可する追加のオリジン（E2E の模擬サーバー用）。本番では無視する。
   */
  GOOGLE_CHAT_API_ORIGIN_FOR_TESTS?: string;
  /**
   * DEV_TOOLS が "1" のときだけ有効。
   * Google Chat の通知をまとめる待ち時間（ミリ秒）。本番では無視する。
   */
  GOOGLE_CHAT_BATCH_MS_FOR_TESTS?: string;
  /** Claude API のキー（`wrangler secret put ANTHROPIC_API_KEY`）。無ければ AI アシスタントは無効 */
  ANTHROPIC_API_KEY?: string;
  /** 1 人が 1 日（日本時間）に質問できる回数。省略時は 30。正の整数でなければ 30 */
  ASSISTANT_DAILY_LIMIT?: string;
  /**
   * DEV_TOOLS が "1" のときだけ有効。
   * E2E の模擬サーバーの origin（例: http://localhost:4330）。SDK の baseURL に渡す。本番では無視する。
   */
  ANTHROPIC_API_ORIGIN_FOR_TESTS?: string;
}

export interface WorkspaceRow {
  id: string;
  name: string;
  url_key: string;
  /** 利用できるメールドメインの JSON 配列。空配列なら制限なし */
  allowed_domains: string;
  created_at: number;
  updated_at: number;
}

export type AppVars = {
  user: Me;
  /** Google（または開発用ログイン）がメールアドレスを確認済みか */
  emailVerified: boolean;
  workspace: WorkspaceRow;
  role: Role;
};

export type AppEnv = { Bindings: Env; Variables: AppVars };
