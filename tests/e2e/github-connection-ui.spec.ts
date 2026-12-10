// 設定 → GitHub 連携の「接続」欄と、管理者向けの帯。サーバー側は github-connection.spec.ts が確かめる。
// ここでは、画面から登録・差し替え・解除でき、トークンの値が画面に出ないことを確かめる。

import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import type { BootstrapPayload, GitHubConnection } from "../../shared/types";
import { devSignIn, dismissWelcome, inviteToken, uniqueEmail } from "./helpers";
import { addGitHubRepo, githubMock, resetGitHubMock, startGitHubMock } from "./github-mock";

const CLIENT = { "x-sen-client": "1" };
const T1 = "github_pat_e2e_ui_aaaa_1111";
const T2 = "github_pat_e2e_ui_bbbb_2222";
const T3 = "github_pat_e2e_ui_cccc_3333";
const BAD = "github_pat_e2e_ui_notvalid_9999";
const TOKENS = [T1, T2, T3, BAD];

test.describe.serial("GitHub 連携の接続の画面", () => {
  test.describe.configure({ timeout: 90_000 });

  let server: Server | undefined;
  const contexts: BrowserContext[] = [];
  let admin: Page;
  let member: Page;
  let ws = "";
  let teamId = "";

  test.beforeAll(async ({ browser }) => {
    resetGitHubMock();
    for (const token of [T1, T2, T3]) githubMock.validTokens.add(token);
    addGitHubRepo("acme/ui-widgets", { id: 5101 });
    server = await startGitHubMock();
    const context = await browser.newContext();
    contexts.push(context);
    admin = await context.newPage();
    await devSignIn(admin, { name: "接続画面 管理者" });
    const created = await admin.request.post("/api/workspaces", { headers: CLIENT, data: { name: `接続画面 ${Date.now()}` } });
    expect(created.ok(), await created.text()).toBeTruthy();
    ws = ((await created.json()) as { workspaceKey: string }).workspaceKey;
    teamId = (await bootstrap(admin)).teams[0].id;
    const email = uniqueEmail("conn-ui-member");
    const invited = await admin.request.post("/api/invitations", { params: { ws }, headers: CLIENT, data: { emails: [email], role: "member" } });
    expect(invited.ok(), await invited.text()).toBeTruthy();
    const { results } = (await invited.json()) as { results: { link: string }[] };
    member = await newMember(browser, contexts, email, inviteToken(results[0].link));
  });

  test.afterAll(async () => {
    // リトライで同じ DB を使っても 409 にならないよう、この spec が作った連携を外す（無ければ無視）
    await admin?.request.delete(`/api/github/repos/${teamId}`, { params: { ws }, headers: CLIENT }).catch(() => undefined);
    for (const context of contexts) await context.close();
    await new Promise<void>((resolve, reject) => server?.close((err) => (err ? reject(err) : resolve())) ?? resolve());
  });

  test("管理者でない人には、接続の欄も帯も出ず、接続の API も呼ばない", async () => {
    const calls: string[] = [];
    member.on("request", (req) => {
      if (new URL(req.url()).pathname === "/api/github/connection") calls.push(req.method());
    });
    await member.goto(`/${ws}/settings/workspace`);
    await expect(member.getByRole("heading", { name: "ワークスペース" })).toBeVisible();
    await expect(member.getByTestId("github-section")).toHaveCount(0);
    await expect(member.getByTestId("github-connection")).toHaveCount(0);
    await expect(member.getByTestId("github-connection-banner")).toHaveCount(0);
    await member.waitForTimeout(800);
    expect(calls).toEqual([]);
  });

  test("管理者は未接続を見て、使えないトークンはエラーの toast で未接続のまま", async () => {
    await admin.goto(`/${ws}/settings/workspace`);
    await dismissWelcome(admin);
    await expect(admin.getByTestId("github-connection-none")).toContainText("GitHub に接続していません");
    await expect(admin.getByTestId("github-connection-guide")).toHaveAttribute("href", /14-github\.md/);
    await expect(admin.getByTestId("github-connection-banner")).toHaveCount(0);
    await admin.getByTestId("github-connection-register").click();
    await expect(admin.getByTestId("github-connection-token")).toHaveAttribute("type", "password");
    await expect(admin.getByTestId("github-connection-token")).toHaveAttribute("autocomplete", "off");
    await admin.getByTestId("github-connection-token").fill(BAD);
    await admin.getByTestId("github-connection-owner").fill("acme");
    await admin.getByTestId("github-connection-save").click();
    await expect(admin.getByTestId("toast").filter({ hasText: "トークンが使えません" })).toBeVisible();
    await expect(admin.getByTestId("github-connection-form")).toBeVisible();
    expect(await connection()).toMatchObject({ source: null });
    // 閉じると入力は消え、未接続のまま
    await admin.getByTestId("github-connection-cancel").click();
    await expect(admin.getByTestId("github-connection-none")).toBeVisible();
  });

  test("トークンを登録すると、接続済みの行に login・owner・末尾 4 文字が出て、トークンの値はどこにも出ない", async () => {
    await admin.getByTestId("github-connection-register").click();
    await admin.getByTestId("github-connection-token").fill(T1);
    await admin.getByTestId("github-connection-owner").fill("acme");
    await expect(admin.getByTestId("github-connection-no-expiry")).toBeChecked();
    await admin.getByTestId("github-connection-save").click();
    await expect(admin.getByTestId("toast").filter({ hasText: "接続しました" })).toBeVisible();
    const summary = admin.getByTestId("github-connection-summary");
    await expect(summary).toContainText("sen-bot");
    await expect(summary).toContainText("acme");
    await expect(summary).toContainText("…1111");
    await expect(summary).toContainText("期限なし");
    await expect(admin.getByTestId("github-connection-active")).toBeVisible();
    await expect(admin.getByTestId("github-connection-form")).toHaveCount(0);
    await expect(admin.getByTestId("github-connection-banner")).toHaveCount(0);
    // ログインは接続の欄に出るので、別の「トークン」の行は出ない
    await expect(admin.getByTestId("github-login")).toHaveCount(0);
    expectNoTokens(await admin.content());
    expect(await admin.evaluate(() => document.body.innerText)).not.toContain("github_pat_");
    // 入力欄を開き直しても、前のトークンは残っていない
    await admin.getByTestId("github-connection-replace").click();
    await expect(admin.getByTestId("github-connection-token")).toHaveValue("");
    await expect(admin.getByTestId("github-connection-owner")).toHaveValue("acme");
    await admin.getByTestId("github-connection-cancel").click();
  });

  test("手動の webhook では、表の接続のときだけ secret が表示される", async () => {
    githubMock.hookStatus = 403;
    const linked = await admin.request.post("/api/github/repos", { params: { ws }, headers: CLIENT, data: { teamId, repo: "acme/ui-widgets" } });
    expect(linked.ok(), await linked.text()).toBeTruthy();
    githubMock.hookStatus = 201;
    await admin.reload();
    const key = (await bootstrap(admin)).teams[0].key;
    const manual = admin.getByTestId(`github-webhook-manual-${key}`);
    await expect(manual).toBeVisible();
    await expect(manual).toContainText("Webhook を自動で作れませんでした。sen-bot にこのリポジトリの Admin 権限があるか確かめてください");
    const current = await connection();
    await expect(admin.getByTestId(`github-webhook-secret-${key}`)).toHaveText(current.webhookSecret!);
    await expect(admin.getByTestId(`github-webhook-url-${key}`)).toHaveText(current.webhookUrl);
    await expect(manual).not.toContainText("GITHUB_WEBHOOK_SECRET");
    await expect(admin.getByTestId(`github-webhook-secret-copy-${key}`)).toBeVisible();
  });

  test("期限を 10 日後で差し替えると、注意の表示と帯が出る", async () => {
    await admin.getByTestId("github-connection-replace").click();
    await admin.getByTestId("github-connection-token").fill(T2);
    await admin.getByTestId("github-connection-no-expiry").uncheck();
    // 日付はブラウザーの時刻（Asia/Tokyo 固定）で作る。Node のローカル時刻だと、UTC の 15:00 以降に 1 日ずれる
    const value = await admin.evaluate(() => {
      const date = new Date(Date.now() + 10 * 86_400_000);
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    });
    await admin.getByTestId("github-connection-expires").fill(value);
    await admin.getByTestId("github-connection-save").click();
    await expect(admin.getByTestId("toast").filter({ hasText: "差し替えました" })).toBeVisible();
    await expect(admin.getByTestId("github-connection-summary")).toContainText("…2222");
    await expect(admin.getByTestId("github-connection-summary")).toContainText(`${value} まで`);
    await expect(admin.getByTestId("github-connection-expiry-warning")).toHaveText("あと 10 日で切れます");
    await expect(admin.getByTestId("github-connection-expiring")).toBeVisible();
    const banner = admin.getByTestId("github-connection-banner");
    await expect(banner).toContainText("あと 10 日で切れます");
    await expect(banner.getByRole("link", { name: "設定を開く" })).toBeVisible();
    // ほかの画面でも出る。設定を開くで設定へ戻れる
    await admin.goto(`/${ws}/my-issues`);
    await expect(admin.getByTestId("github-connection-banner")).toContainText("あと 10 日で切れます");
    await admin.getByTestId("github-connection-banner-link").click();
    await expect(admin).toHaveURL(new RegExp(`/${ws}/settings/workspace$`));
    expectNoTokens(await admin.content());
  });

  test("接続が invalid になると、帯と無効の表示が出て、差し替えで消える", async () => {
    githubMock.validTokens.delete(T2);
    await createIssue("止まる課題");
    await expect.poll(async () => (await connection()).status, { timeout: 20_000 }).toBe("invalid");
    await admin.reload();
    const banner = admin.getByTestId("github-connection-banner");
    await expect(banner).toContainText("GitHub のトークンが使えないため、同期を止めています。");
    await expect(admin.getByTestId("github-connection-invalid")).toContainText("トークンが使えません。同期を止めています");
    // 定型の lastError は、上の文と重なるので出さない
    await expect(admin.getByTestId("github-connection-invalid")).not.toContainText("GitHub のトークンが無効です");
    await expect(admin.getByTestId("github-login")).toHaveCount(0);
    await expect(admin.getByTestId("github-error")).toHaveCount(0);
    await expect(admin.getByTestId("github-connection-replace")).toBeVisible();
    await admin.getByTestId("github-connection-replace").click();
    await expect(admin.getByTestId("github-connection-no-expiry")).not.toBeChecked();
    await admin.getByTestId("github-connection-token").fill(T3);
    await admin.getByTestId("github-connection-no-expiry").check();
    await admin.getByTestId("github-connection-save").click();
    await expect(admin.getByTestId("github-connection-active")).toBeVisible();
    await expect(admin.getByTestId("github-connection-summary")).toContainText("…3333");
    await expect(banner).toHaveCount(0);
    await expect(admin.getByTestId("github-connection-invalid")).toHaveCount(0);
  });

  test("期限切れの接続は、期限切れと出る", async () => {
    const expiresAt = Date.now() + 60_000;
    const put = await admin.request.put("/api/github/connection", { params: { ws }, headers: CLIENT, data: { token: T3, owner: "acme", expiresAt } });
    expect(put.ok(), await put.text()).toBeTruthy();
    // 判定の時刻を渡す（実時間の経過に頼らない）
    const run = await admin.request.post("/api/dev/github/expire-credentials", { headers: CLIENT, data: { now: expiresAt } });
    expect(((await run.json()) as { expired: number }).expired).toBeGreaterThanOrEqual(1);
    await admin.reload();
    await expect(admin.getByTestId("github-connection-invalid")).toContainText("期限が切れました");
    await expect(admin.getByTestId("github-connection-banner")).toContainText("同期を止めています");
    // 無期限で差し替えて戻す
    await admin.getByTestId("github-connection-replace").click();
    await admin.getByTestId("github-connection-token").fill(T3);
    await admin.getByTestId("github-connection-no-expiry").check();
    await admin.getByTestId("github-connection-save").click();
    await expect(admin.getByTestId("github-connection-active")).toBeVisible();
    await expect(admin.getByTestId("github-connection-banner")).toHaveCount(0);
  });

  test("接続を外すと確認が出て、外すと未接続に戻る。キャンセルなら残る", async () => {
    await admin.getByTestId("github-connection-disconnect").click();
    await expect(admin.getByText("GitHub との接続を外しますか？")).toBeVisible();
    await expect(admin.getByText("同期が止まります。リポジトリと課題の紐づけは残ります。")).toBeVisible();
    await admin.keyboard.press("Escape");
    await expect(admin.getByTestId("github-connection-active")).toBeVisible();
    expect(await connection()).toMatchObject({ source: "table" });
    await admin.getByTestId("github-connection-disconnect").click();
    await admin.getByTestId("confirm-ok").click();
    await expect(admin.getByTestId("github-connection-none")).toBeVisible();
    expect(await connection()).toMatchObject({ source: null, status: null });
    await expect(admin.getByTestId("github-login")).toHaveCount(0);
    expect((await bootstrap(admin)).githubRepos).toHaveLength(1);
  });

  test("接続を外したあとも、連携済みのリポジトリと「連携を外す」が見え、新しい連携のフォームは出ない。外せる", async () => {
    const key = (await bootstrap(admin)).teams[0].key;
    await admin.reload();
    await expect(admin.getByTestId("github-connection-none")).toBeVisible();
    await expect(admin.getByTestId(`github-repo-name-${key}`)).toHaveText("acme/ui-widgets");
    await expect(admin.getByTestId(`github-unlink-${key}`)).toBeVisible();
    // 接続が無いので、webhook の案内・自動の移動の保存・新しい連携のフォームは出さない
    await expect(admin.getByTestId(`github-webhook-${key}`)).toHaveCount(0);
    await expect(admin.getByTestId(`github-pr-save-${key}`)).toHaveCount(0);
    await expect(admin.getByTestId(`github-repo-${key}`)).toHaveCount(0);
    await admin.getByTestId(`github-unlink-${key}`).click();
    await admin.getByTestId("confirm-ok").click();
    await expect(admin.getByTestId(`github-repo-name-${key}`)).toHaveCount(0);
    expect((await bootstrap(admin)).githubRepos).toHaveLength(0);
    // 連携が無く、接続も無いときは、フォームの代わりに案内を出す
    await expect(admin.getByTestId(`github-repo-${key}`)).toHaveCount(0);
    await expect(admin.getByTestId("github-connect-first")).toBeVisible();
  });

  test("ワークスペース A の接続の応答が、B に切り替えたあとに届いても、B には A の接続が出ない", async () => {
    // A: 期限が 5 日後の接続（帯が出る）。B: 未接続の別のワークスペース
    const put = await admin.request.put("/api/github/connection", { params: { ws }, headers: CLIENT, data: { token: T3, owner: "acme", expiresAt: Date.now() + 5 * 86_400_000 } });
    expect(put.ok(), await put.text()).toBeTruthy();
    const secret = (await connection()).webhookSecret;
    const created = await admin.request.post("/api/workspaces", { headers: CLIENT, data: { name: `接続画面 B ${Date.now()}` } });
    expect(created.ok(), await created.text()).toBeTruthy();
    const wsB = ((await created.json()) as { workspaceKey: string }).workspaceKey;

    const page = await admin.context().newPage();
    let releaseA: () => void = () => {};
    const held = new Promise<void>((resolve) => (releaseA = resolve));
    let aRequested = false;
    await page.route(
      (url) => url.pathname === "/api/github/connection" && url.searchParams.get("ws") === ws,
      async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        aRequested = true;
        const response = await route.fetch();
        await held;
        await route.fulfill({ response });
      },
    );
    await page.goto(`/${ws}/settings/workspace`);
    await dismissWelcome(page);
    await expect.poll(() => aRequested).toBe(true);
    // A の応答が止まっている間に、画面の中で B へ切り替える
    await page.evaluate((to) => {
      window.history.pushState({}, "", to);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, `/${wsB}/settings/workspace`);
    await expect(page).toHaveURL(new RegExp(`/${wsB}/settings/workspace$`));
    await expect(page.getByTestId("github-connection-none")).toBeVisible();
    // A の応答を通す。B の画面に A の内容は出ない
    releaseA();
    await page.waitForTimeout(1000);
    await expect(page.getByTestId("github-connection-none")).toBeVisible();
    await expect(page.getByTestId("github-connection-summary")).toHaveCount(0);
    await expect(page.getByTestId("github-connection-banner")).toHaveCount(0);
    const text = await page.evaluate(() => document.body.innerText);
    expect(text).not.toContain("sen-bot");
    expect(text).not.toContain("…3333");
    if (secret) expect(await page.content()).not.toContain(secret);
    await page.close();
  });

  test("開いたままのあいだに接続が invalid になっても、タブが見えるようになると帯が出る", async () => {
    const put = await admin.request.put("/api/github/connection", { params: { ws }, headers: CLIENT, data: { token: T3, owner: "acme", expiresAt: null } });
    expect(put.ok(), await put.text()).toBeTruthy();
    // 同期が GitHub を呼ぶよう、リポジトリを連携しておく
    const linked = await admin.request.post("/api/github/repos", { params: { ws }, headers: CLIENT, data: { teamId, repo: "acme/ui-widgets" } });
    expect(linked.ok(), await linked.text()).toBeTruthy();
    const page = await admin.context().newPage();
    await page.clock.install({ time: new Date() });
    await page.goto(`/${ws}/settings/workspace`);
    await dismissWelcome(page);
    await expect(page.getByTestId("github-connection-active")).toBeVisible();
    await expect(page.getByTestId("github-connection-banner")).toHaveCount(0);
    // サーバー側で接続を invalid にする（ページは読み直さない）
    githubMock.validTokens.delete(T3);
    await createIssue("止まる課題 2");
    await expect.poll(async () => (await connection()).status, { timeout: 20_000 }).toBe("invalid");
    // 60 秒の間引きより前は、読み直さない
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForTimeout(500);
    await expect(page.getByTestId("github-connection-banner")).toHaveCount(0);
    // 時計を進めてから見えるようになったことにすると、帯が出る
    await page.clock.fastForward(61_000);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(page.getByTestId("github-connection-banner")).toContainText("同期を止めています");
    await page.close();
  });

  test("初回の取得に失敗すると、読み込めなかった旨と再読み込みのボタンが出て、押すと接続が出る", async () => {
    const page = await admin.context().newPage();
    let fail = true;
    await page.route("**/api/github/connection?*", (route) => {
      if (route.request().method() === "GET" && fail) return route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
      return route.continue();
    });
    await page.goto(`/${ws}/settings/workspace`);
    await dismissWelcome(page);
    await expect(page.getByTestId("github-connection-load-failed")).toContainText("接続の状態を読み込めませんでした。");
    fail = false;
    await page.getByTestId("github-connection-retry").click();
    await expect(page.getByTestId("github-connection-load-failed")).toHaveCount(0);
    await expect(page.getByTestId("github-connection")).toBeVisible();
    await page.close();
  });

  async function connection(): Promise<GitHubConnection> {
    const res = await admin.request.get("/api/github/connection", { params: { ws } });
    expect(res.ok(), await res.text()).toBeTruthy();
    return (await res.json()) as GitHubConnection;
  }

  async function bootstrap(page: Page): Promise<BootstrapPayload> {
    const res = await page.request.get("/api/bootstrap", { params: { ws } });
    expect(res.ok(), await res.text()).toBeTruthy();
    return (await res.json()) as BootstrapPayload;
  }

  async function createIssue(title: string): Promise<void> {
    const res = await admin.request.post("/api/mutate", {
      params: { ws },
      headers: CLIENT,
      data: { ops: [{ clientId: randomUUID(), mutation: { type: "issue.create", args: { id: randomUUID(), teamId, title, description: "本文" } } }] },
    });
    expect(res.ok(), await res.text()).toBeTruthy();
  }
});

async function newMember(browser: Browser, contexts: BrowserContext[], email: string, token: string): Promise<Page> {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await devSignIn(page, { email, name: "接続画面 メンバー" });
  const joined = await page.request.post(`/api/invite/${token}/accept`, { headers: CLIENT, data: {} });
  expect(joined.ok(), await joined.text()).toBeTruthy();
  return page;
}

function expectNoTokens(text: string) {
  for (const token of TOKENS) expect(text).not.toContain(token);
}
