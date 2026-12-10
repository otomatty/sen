import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT ?? 4320);
const ANTHROPIC_PORT = Number(process.env.E2E_ANTHROPIC_PORT ?? 4330);
const GITHUB_PORT = Number(process.env.E2E_GITHUB_PORT ?? 4339);
const GCHAT_PORT = Number(process.env.E2E_GCHAT_PORT ?? 4341);
const persist = path.join(os.tmpdir(), "sen-e2e-state");
const githubVarsPath = path.join(os.tmpdir(), "sen-e2e-github.vars");
// Google ログインは「Google の画面へ移るところ」までを確かめるので、ダミーの認証情報を使う。
// ビルドが書き出す dist/sen/.dev.vars の末尾に足すと、手元の .env.local の値より優先される。
const GOOGLE_DUMMY = "GOOGLE_CLIENT_ID=e2e-google-client-id\\nGOOGLE_CLIENT_SECRET=e2e-google-client-secret\\n";
// AI アシスタントは模擬の Claude に向ける。GOOGLE_DUMMY と同じく、ビルド後の .dev.vars の末尾に足す。
const ANTHROPIC_DUMMY = `ANTHROPIC_API_KEY=e2e-anthropic-key\\nANTHROPIC_API_ORIGIN_FOR_TESTS=http://localhost:${ANTHROPIC_PORT}\\nASSISTANT_DAILY_LIMIT=3\\n`;
const GOOGLE_CHAT_DUMMY = `GOOGLE_CHAT_API_ORIGIN_FOR_TESTS=http://localhost:${GCHAT_PORT}\\nGOOGLE_CHAT_BATCH_MS_FOR_TESTS=1500\\n`;
// 招待メールを送る設定があるときの表示を確かめる。ローカルの Miniflare は実際には送らず、記録するだけ。
const INVITE_EMAIL_FROM = "INVITE_EMAIL_FROM=invite@example.com\\n";

// リフレッシュトークンの猶予切れを E2E で短時間に確かめる。
const OAUTH_REFRESH_GRACE = "OAUTH_REFRESH_GRACE_MS_FOR_TESTS=5000\\n";

const githubOriginLine = `GITHUB_API_ORIGIN_FOR_TESTS=http://localhost:${GITHUB_PORT}`;
if (!process.env.TEST_WORKER_INDEX) {
  fs.writeFileSync(
    githubVarsPath,
    [
      "GITHUB_WORKSPACE=github-e2e",
      "GITHUB_TOKEN=e2e-github-token",
      "GITHUB_WEBHOOK_SECRET=e2e-github-webhook-secret",
      "GITHUB_SYNC_DELAY_MS=200",
      // ワークスペースごとのトークンの暗号化（base64 の 32 バイト。E2E 専用の固定値）
      "GITHUB_TOKEN_KEY=c2VuLWUyZS1naXRodWItdG9rZW4ta2V5LTMyYnl0ZXM=",
      githubOriginLine,
      "",
    ].join("\n"),
  );
}

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://localhost:${PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
    viewport: { width: 1360, height: 860 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1360, height: 860 } } }],
  webServer: {
    // 毎回まっさらな DB で、本番と同じビルドを動かす
    command: `rm -rf ${persist} && bunx vite build && printf '${GOOGLE_DUMMY}${INVITE_EMAIL_FROM}${OAUTH_REFRESH_GRACE}' >> dist/sen/.dev.vars && cat '${githubVarsPath}' >> dist/sen/.dev.vars && printf '${ANTHROPIC_DUMMY}${GOOGLE_CHAT_DUMMY}' >> dist/sen/.dev.vars && bunx vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/api/health`,
    env: { SEN_PERSIST_DIR: persist, PORT: String(PORT) },
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
