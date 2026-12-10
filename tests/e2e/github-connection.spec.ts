// ワークスペースごとの GitHub の接続（sen-bot の fine-grained PAT）。
// 環境変数の対象（github-e2e）とは別のワークスペースを作り、表に置いたトークンで同期が動くことを確かめる。
// 表に行が無い github-e2e が今までどおり動くことは、github.spec.ts が確かめる。

import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import type { AuditAction } from "../../shared/audit";
import type { AccountDeletionPreview, BootstrapPayload, GitHubConnection, GitHubStatus } from "../../shared/types";
import { GitHubKeyError, decryptSecret, encryptSecret } from "../../worker/github/credentials";
import { githubSignature } from "../../worker/github/signature";
import { devSignIn, inviteToken, uniqueEmail } from "./helpers";
import { GITHUB_TOKEN, addGitHubRepo, githubMock, resetGitHubMock, startGitHubMock } from "./github-mock";

const CLIENT = { "x-sen-client": "1" };
const ENV_SECRET = "e2e-github-webhook-secret";
const KEY = "c2VuLWUyZS1naXRodWItdG9rZW4ta2V5LTMyYnl0ZXM=";
const A1 = "github_pat_e2e_conn_a_1111";
const A2 = "github_pat_e2e_conn_a_2222";
const A3 = "github_pat_e2e_conn_a_3333";
const B1 = "github_pat_e2e_conn_b_4444";
const B2 = "github_pat_e2e_conn_b_5555";
const ALL_TOKENS = [A1, A2, A3, B1, B2];

interface AuditEntry {
  action: AuditAction;
  actor_id: string | null;
  data: string;
}

test("暗号化は往復で戻り、別のワークスペース ID や別の鍵では復号できない", async () => {
  const env = { GITHUB_TOKEN_KEY: KEY };
  const sealed = await encryptSecret(env, "workspace-a", A1);
  expect(sealed.ciphertext).not.toContain(A1);
  expect(await decryptSecret(env, "workspace-a", sealed.ciphertext, sealed.iv)).toBe(A1);
  await expect(decryptSecret(env, "workspace-b", sealed.ciphertext, sealed.iv)).rejects.toBeInstanceOf(GitHubKeyError);
  const other = { GITHUB_TOKEN_KEY: Buffer.alloc(32, 7).toString("base64") };
  await expect(decryptSecret(other, "workspace-a", sealed.ciphertext, sealed.iv)).rejects.toBeInstanceOf(GitHubKeyError);
  // IV は毎回変わる
  const again = await encryptSecret(env, "workspace-a", A1);
  expect(again.iv).not.toBe(sealed.iv);
  expect(again.ciphertext).not.toBe(sealed.ciphertext);
  await expect(encryptSecret({}, "workspace-a", A1)).rejects.toThrow("暗号化の鍵が設定されていません");
  await expect(encryptSecret({ GITHUB_TOKEN_KEY: "c2hvcnQ=" }, "workspace-a", A1)).rejects.toBeInstanceOf(GitHubKeyError);
});

test("ワークスペースの削除で github_hook の後始末を予約し、模擬 GitHub の hook を消す。失敗すれば残る", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const run = spawnSync("bun", ["tests/e2e/github-sync-retry.ts", "--hook-cleanup"], { cwd: root, encoding: "utf8", timeout: 120_000 });
  if (run.status !== 0) throw new Error([run.error?.message, run.stdout, run.stderr].filter(Boolean).join("\n"));
});

test.describe.serial("ワークスペースごとの GitHub の接続", () => {
  test.describe.configure({ timeout: 90_000 });

  let server: Server | undefined;
  const contexts: BrowserContext[] = [];
  let adminA: Page;
  let adminB: Page;
  let member: Page;
  let wsA = "";
  let wsB = "";
  let idA = "";
  let idB = "";
  let teamA = "";
  let teamB = "";
  let origin = "";

  test.beforeAll(async ({ browser }) => {
    resetGitHubMock();
    for (const token of ALL_TOKENS) githubMock.validTokens.add(token);
    githubMock.owners.set("octo-user", "user");
    addGitHubRepo("acme/conn-widgets", { id: 5201 });
    addGitHubRepo("acme/conn-other", { id: 5202 });
    server = await startGitHubMock();
    ({ page: adminA, ws: wsA } = await adminWithWorkspace(browser, contexts, "接続 管理者 A"));
    ({ page: adminB, ws: wsB } = await adminWithWorkspace(browser, contexts, "接続 管理者 B"));
    const a = await bootstrap(adminA, wsA);
    const b = await bootstrap(adminB, wsB);
    idA = a.workspace.id;
    idB = b.workspace.id;
    teamA = a.teams[0].id;
    teamB = b.teams[0].id;
    origin = new URL(test.info().project.use.baseURL!).origin;
    // 一般メンバー（A）
    const email = uniqueEmail("conn-member");
    const invited = await adminA.request.post("/api/invitations", { params: { ws: wsA }, headers: CLIENT, data: { emails: [email], role: "member" } });
    expect(invited.ok(), await invited.text()).toBeTruthy();
    const { results } = (await invited.json()) as { results: { link: string }[] };
    const context = await browser.newContext();
    contexts.push(context);
    member = await context.newPage();
    await devSignIn(member, { email, name: "接続 メンバー" });
    const joined = await member.request.post(`/api/invite/${inviteToken(results[0].link)}/accept`, { headers: CLIENT, data: {} });
    expect(joined.ok(), await joined.text()).toBeTruthy();
  });

  test.afterAll(async () => {
    // リトライで同じ DB を使っても、前の試行のリポジトリ連携が残って 409 にならないよう、この spec が作った連携を外す
    for (const [page, ws, teamId] of [[adminA, wsA, teamA], [adminB, wsB, teamB]] as const) {
      await page?.request.delete(`/api/github/repos/${teamId}`, { params: { ws }, headers: CLIENT }).catch(() => undefined);
    }
    for (const context of contexts) await context.close();
    await new Promise<void>((resolve, reject) => server?.close((err) => (err ? reject(err) : resolve())) ?? resolve());
  });

  test("管理者でない人は取得・登録・解除が 403", async () => {
    const get = await member.request.get("/api/github/connection", { params: { ws: wsA } });
    expect(get.status()).toBe(403);
    const put = await member.request.put("/api/github/connection", { params: { ws: wsA }, headers: CLIENT, data: { token: A1, owner: "acme", expiresAt: null } });
    expect(put.status()).toBe(403);
    const del = await member.request.delete("/api/github/connection", { params: { ws: wsA }, headers: CLIENT });
    expect(del.status()).toBe(403);
    expect(await getConnection(adminA, wsA)).toMatchObject({ source: null, status: null });
  });

  test("入力の誤り、使えないトークン、見えない連携先は 400 で保存されない", async () => {
    const bad: Record<string, unknown>[] = [
      { token: "", owner: "acme", expiresAt: null },
      { token: "x".repeat(256), owner: "acme", expiresAt: null },
      { token: "github pat", owner: "acme", expiresAt: null },
      { token: A1, owner: "", expiresAt: null },
      { token: A1, owner: "-acme", expiresAt: null },
      { token: A1, owner: "acme/widgets", expiresAt: null },
      { token: A1, owner: "acme", expiresAt: Date.now() - 1000 },
      { token: A1, owner: "acme", expiresAt: "tomorrow" },
    ];
    for (const data of bad) {
      const res = await adminA.request.put("/api/github/connection", { params: { ws: wsA }, headers: CLIENT, data });
      expect(res.status(), JSON.stringify(data)).toBe(400);
    }
    // 模擬 GitHub が 401 を返すトークン
    const rejected = await adminA.request.put("/api/github/connection", {
      params: { ws: wsA }, headers: CLIENT, data: { token: "github_pat_e2e_not_registered", owner: "acme", expiresAt: null },
    });
    expect(rejected.status()).toBe(400);
    expect(((await rejected.json()) as { error: string }).error).toBe("トークンが使えません");
    // 連携先が Organization にもユーザーにも見えない
    const ghost = await adminA.request.put("/api/github/connection", { params: { ws: wsA }, headers: CLIENT, data: { token: A1, owner: "ghost-org", expiresAt: null } });
    expect(ghost.status()).toBe(400);
    expect(await getConnection(adminA, wsA)).toMatchObject({ source: null, status: null });
    expect(await auditActions(adminA, wsA)).not.toContain("github.connect");
  });

  test("正しいトークンは暗号化して保存され、取得してもトークン本体は返らず、監査ログに 1 件残る", async () => {
    const res = await adminA.request.put("/api/github/connection", {
      params: { ws: wsA }, headers: CLIENT, data: { token: A1, owner: "acme", expiresAt: Date.now() + 86_400_000 },
    });
    const text = await res.text();
    expect(res.status(), text).toBe(200);
    expectNoTokens(text);
    const connection = JSON.parse(text) as GitHubConnection;
    expect(connection).toMatchObject({
      source: "table", status: "active", login: "sen-bot", owner: "acme", tokenLast4: "1111", lastError: null,
      webhookUrl: `${origin}/api/github/webhook/${idA}`,
    });
    expect(connection.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(connection.expiresAt).toBeGreaterThan(Date.now());

    const got = await adminA.request.get("/api/github/connection", { params: { ws: wsA } });
    const gotText = await got.text();
    expectNoTokens(gotText);
    expect(JSON.parse(gotText)).toEqual(connection);

    const entries = await auditEntries(adminA, wsA, "github.connect");
    expect(entries).toHaveLength(1);
    const data = JSON.parse(entries[0].data) as Record<string, unknown>;
    expect(data).toMatchObject({ login: "sen-bot", owner: "acme", tokenLast4: "1111" });
    expect(Object.keys(data).sort()).toEqual(["expiresAt", "login", "owner", "tokenLast4"]);
    expectNoTokens(JSON.stringify(await auditEntries(adminA, wsA)));

    // 状態・ブートストラップにもトークンは出ない
    const status = await adminA.request.get("/api/github/status", { params: { ws: wsA } });
    const statusText = await status.text();
    expectNoTokens(statusText);
    expect((JSON.parse(statusText) as GitHubStatus)).toMatchObject({ enabled: true, login: "sen-bot", error: null, webhookUrl: connection.webhookUrl });
    expectNoTokens(JSON.stringify(await bootstrap(adminA, wsA)));
  });

  test("差し替えでは secret が変わらず、token_replace が残る。連携先がユーザーでも登録できる", async () => {
    const before = await getConnection(adminA, wsA);
    const res = await adminA.request.put("/api/github/connection", { params: { ws: wsA }, headers: CLIENT, data: { token: A2, owner: "acme", expiresAt: null } });
    expect(res.status(), await res.text()).toBe(200);
    const after = (await res.json()) as GitHubConnection;
    expect(after).toMatchObject({ source: "table", status: "active", tokenLast4: "2222", expiresAt: null });
    expect(after.webhookSecret).toBe(before.webhookSecret);
    const connects = await auditEntries(adminA, wsA, "github.connect");
    expect(connects).toHaveLength(1);
    const replaces = await auditEntries(adminA, wsA, "github.token_replace");
    expect(replaces).toHaveLength(1);
    expect(JSON.parse(replaces[0].data)).toEqual({ tokenLast4: { from: "1111", to: "2222" }, login: "sen-bot", owner: "acme", expiresAt: null });
    expectNoTokens(JSON.stringify(replaces));

    // B は連携先がユーザー（GET /orgs が 404 のあと GET /users で見える）
    const b = await adminB.request.put("/api/github/connection", { params: { ws: wsB }, headers: CLIENT, data: { token: B1, owner: "octo-user", expiresAt: null } });
    expect(b.status(), await b.text()).toBe(200);
    const bConn = (await b.json()) as GitHubConnection;
    expect(bConn.webhookSecret).not.toBe(after.webhookSecret);
    expect(bConn.webhookUrl).toBe(`${origin}/api/github/webhook/${idB}`);
  });

  test("表のトークンで同期が動き、hook はワークスペースの URL と secret で作られる", async () => {
    const connection = await getConnection(adminA, wsA);
    const linked = await adminA.request.post("/api/github/repos", { params: { ws: wsA }, headers: CLIENT, data: { teamId: teamA, repo: "acme/conn-widgets" } });
    expect(linked.status(), await linked.text()).toBe(200);
    const hook = githubMock.hooks.find((item) => item.fullName === "acme/conn-widgets");
    expect(hook?.url).toBe(`${origin}/api/github/webhook/${idA}`);
    expect(hook?.secret).toBe(connection.webhookSecret);
    expect(githubMock.requests.find((item) => item.method === "POST" && item.path === "/repos/acme/conn-widgets/hooks")?.token).toBe(A2);

    await createIssue(adminA, wsA, teamA, "表のトークンで同期");
    const remote = await waitMockIssue("acme/conn-widgets", "表のトークンで同期");
    expect(remote).toBeTruthy();
    const created = githubMock.requests.filter((item) => item.method === "POST" && item.path === "/repos/acme/conn-widgets/issues");
    expect(created.length).toBeGreaterThan(0);
    expect(created.every((item) => item.token === A2)).toBe(true);
    await expect.poll(async () => (await bootstrap(adminA, wsA)).githubLinks.length).toBe(1);

    // B も、自分のトークンでリポジトリを連携する
    const linkedB = await adminB.request.post("/api/github/repos", { params: { ws: wsB }, headers: CLIENT, data: { teamId: teamB, repo: "acme/conn-other" } });
    expect(linkedB.status(), await linkedB.text()).toBe(200);
    expect(githubMock.requests.find((item) => item.method === "POST" && item.path === "/repos/acme/conn-other/hooks")?.token).toBe(B1);
  });

  test("同期中に 401 になると接続は invalid になり、監査が 1 件だけ残り、同期は止まる。差し替えで続きから動く", async () => {
    githubMock.validTokens.delete(A2);
    await createIssue(adminA, wsA, teamA, "止まる前の課題");
    await expect.poll(async () => (await getConnection(adminA, wsA)).status, { timeout: 20_000 }).toBe("invalid");
    const invalid = await getConnection(adminA, wsA);
    expect(invalid.lastError).toBe("GitHub のトークンが無効です");
    expect(invalid.lastCheckedAt).not.toBeNull();
    let entries = await auditEntries(adminA, wsA, "github.token_invalid");
    expect(entries).toHaveLength(1);
    expect(entries[0].actor_id).toBeNull();
    expect(JSON.parse(entries[0].data)).toEqual({ status: 401 });
    const status = (await (await adminA.request.get("/api/github/status", { params: { ws: wsA } })).json()) as GitHubStatus;
    expect(status).toMatchObject({ enabled: true, login: null });
    expect(status.error).toContain("無効");
    // 無効のあいだも、紐づけは見える
    expect((await bootstrap(adminA, wsA)).githubRepos).toHaveLength(1);
    // 無効のあいだは、リポジトリの連携を新しく作れない
    const blocked = await adminA.request.post("/api/github/repos", { params: { ws: wsA }, headers: CLIENT, data: { teamId: teamA, repo: "acme/conn-widgets" } });
    expect(blocked.status()).toBe(409);

    // 止まっている間は、課題を作っても GitHub へ要求しない
    const beforeStopped = githubMock.requests.length;
    await createIssue(adminA, wsA, teamA, "止まったあとの課題");
    await new Promise((resolve) => setTimeout(resolve, 4000));
    expect(githubMock.requests.length).toBe(beforeStopped);
    expect(githubMock.issues.some((issue) => issue.title === "止まったあとの課題")).toBe(false);
    entries = await auditEntries(adminA, wsA, "github.token_invalid");
    expect(entries).toHaveLength(1);

    // 差し替えると、待っていた分が続きから流れる
    const replaced = await adminA.request.put("/api/github/connection", { params: { ws: wsA }, headers: CLIENT, data: { token: A3, owner: "acme", expiresAt: null } });
    expect(replaced.status(), await replaced.text()).toBe(200);
    expect(await getConnection(adminA, wsA)).toMatchObject({ status: "active", lastError: null, tokenLast4: "3333" });
    await waitMockIssue("acme/conn-widgets", "止まる前の課題");
    await waitMockIssue("acme/conn-widgets", "止まったあとの課題");
    expect(await auditEntries(adminA, wsA, "github.token_replace")).toHaveLength(2);
    expect(await auditEntries(adminA, wsA, "github.token_invalid")).toHaveLength(1);
  });

  test("ワークスペースごとの Webhook：正しい secret だけが通り、別のワークスペースのリポジトリの配送は無視される", async () => {
    const a = await getConnection(adminA, wsA);
    const b = await getConnection(adminB, wsB);
    const repoA = githubMock.repos.get("acme/conn-widgets")!;
    const repoB = githubMock.repos.get("acme/conn-other")!;
    const secretA = a.webhookSecret!;
    const secretB = b.webhookSecret!;

    const urlA = `/api/github/webhook/${idA}`;
    const urlB = `/api/github/webhook/${idB}`;
    const ping = JSON.stringify({ zen: "keep it logically awesome" });
    expect((await deliver(adminA, urlA, "ping", ping, secretA)).status()).toBe(200);
    expect((await deliver(adminA, urlA, "ping", ping, secretB)).status()).toBe(401);
    expect((await deliver(adminA, urlA, "ping", ping, ENV_SECRET)).status()).toBe(401);
    expect((await deliver(adminA, urlA, "ping", ping, null)).status()).toBe(401);
    expect((await deliver(adminA, urlB, "ping", ping, secretA)).status()).toBe(401);
    expect((await deliver(adminA, `/api/github/webhook/${randomUUID()}`, "ping", ping, secretA)).status()).toBe(401);

    // B のリポジトリに、あとで作られた Issue
    const at = new Date().toISOString();
    githubMock.issues.push({
      id: githubMock.nextIssueId++, number: 1, fullName: "acme/conn-other", title: "B の Issue", body: "", state: "open", state_reason: null,
      labels: [], assignees: [], created_at: at, updated_at: at, user: { login: "someone" },
    });
    const issueB = JSON.stringify({ action: "opened", issue: { number: 1 }, repository: { id: repoB.id, full_name: "acme/conn-other" }, sender: { login: "someone" } });
    const fetchedB = () => githubMock.requests.filter((item) => item.method === "GET" && item.path === "/repos/acme/conn-other/issues/1").length;
    // A の受け口には、A の secret で署名できても、B のリポジトリは受け付けない
    expect((await deliver(adminA, urlA, "issues", issueB, secretA)).status()).toBe(202);
    // 環境変数の受け口にも、環境変数の secret で署名できるだけでは、表の接続のワークスペースは動かない
    expect((await deliver(adminA, "/api/github/webhook", "issues", issueB, ENV_SECRET)).status()).toBe(202);
    const issueA = JSON.stringify({ action: "opened", issue: { number: 77 }, repository: { id: repoA.id, full_name: "acme/conn-widgets" }, sender: { login: "someone" } });
    expect((await deliver(adminA, "/api/github/webhook", "issues", issueA, ENV_SECRET)).status()).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(fetchedB()).toBe(0);
    expect(githubMock.requests.some((item) => item.method === "GET" && item.path === "/repos/acme/conn-widgets/issues/77")).toBe(false);
    expect((await bootstrap(adminA, wsA)).issues.some((issue) => issue.title === "B の Issue")).toBe(false);

    // B 自身の受け口なら、B のトークンで取り込まれる
    expect((await deliver(adminB, urlB, "issues", issueB, secretB)).status()).toBe(202);
    await expect.poll(fetchedB, { timeout: 15_000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await bootstrap(adminB, wsB)).issues.some((issue) => issue.title === "B の Issue"), { timeout: 15_000 }).toBe(true);
    expect(githubMock.requests.filter((item) => item.path === "/repos/acme/conn-other/issues/1").every((item) => item.token === B1)).toBe(true);
    expect((await bootstrap(adminA, wsA)).issues.some((issue) => issue.title === "B の Issue")).toBe(false);
  });

  test("repo_update の監査には変わった列だけが入り、同じ値なら残らない", async () => {
    const data = await bootstrap(adminA, wsA);
    const repo = data.githubRepos.find((item) => item.teamId === teamA)!;
    const states = data.states.filter((state) => state.teamId === teamA);
    const other = states.find((state) => state.id !== repo.prDraftStateId && state.id !== repo.prOpenStateId && state.id !== repo.prMergedStateId)!;
    const patch = (body: Record<string, unknown>) => adminA.request.patch(`/api/github/repos/${teamA}`, { params: { ws: wsA }, headers: CLIENT, data: body });
    const updates = () => auditEntries(adminA, wsA, "github.repo_update");

    expect((await patch({ prDraftStateId: other.id })).status()).toBe(200);
    let entries = await updates();
    expect(entries).toHaveLength(1);
    expect(JSON.parse(entries[0].data)).toEqual({ repo: "acme/conn-widgets", prDraftStateId: { from: repo.prDraftStateId, to: other.id } });

    // 同じ値、渡さない列だけなら、監査を残さない
    expect((await patch({ prDraftStateId: other.id })).status()).toBe(200);
    expect((await patch({})).status()).toBe(200);
    expect(await updates()).toHaveLength(1);

    // 一部だけ変える。変わらない列（draft）は入らず、null への変更は to が null
    expect((await patch({ prDraftStateId: other.id, prOpenStateId: null, prMergedStateId: repo.prMergedStateId })).status()).toBe(200);
    entries = await updates();
    expect(entries).toHaveLength(2);
    expect(JSON.parse(entries[0].data)).toEqual({ repo: "acme/conn-widgets", prOpenStateId: { from: repo.prOpenStateId, to: null } });
    const after = (await bootstrap(adminA, wsA)).githubRepos.find((item) => item.teamId === teamA)!;
    expect(after).toMatchObject({ prDraftStateId: other.id, prOpenStateId: null, prMergedStateId: repo.prMergedStateId });
  });

  test("期限を過ぎた接続は expired になり、監査は 1 件だけで、同期は止まる。差し替えで戻る", async () => {
    const expiresAt = Date.now() + 60_000;
    const put = await adminB.request.put("/api/github/connection", { params: { ws: wsB }, headers: CLIENT, data: { token: B2, owner: "octo-user", expiresAt } });
    expect(put.status(), await put.text()).toBe(200);
    // 判定の時刻を渡す（実時間の経過に頼らない）。期限の直前はまだ、期限ちょうどから expired
    const early = await adminB.request.post("/api/dev/github/expire-credentials", { headers: CLIENT, data: { now: expiresAt - 1 } });
    expect(await early.json()).toEqual({ expired: 0 });
    const run = await adminB.request.post("/api/dev/github/expire-credentials", { headers: CLIENT, data: { now: expiresAt } });
    expect(await run.json()).toEqual({ expired: 1 });
    expect(await getConnection(adminB, wsB)).toMatchObject({ status: "expired", expiresAt, tokenLast4: "5555" });
    const again = await adminB.request.post("/api/dev/github/expire-credentials", { headers: CLIENT, data: { now: expiresAt } });
    expect(await again.json()).toEqual({ expired: 0 });
    const entries = await auditEntries(adminB, wsB, "github.token_expired");
    expect(entries).toHaveLength(1);
    expect(entries[0].actor_id).toBeNull();
    const status = (await (await adminB.request.get("/api/github/status", { params: { ws: wsB } })).json()) as GitHubStatus;
    expect(status.enabled).toBe(true);
    expect(status.error).toContain("期限");
    expect((await bootstrap(adminB, wsB)).githubRepos).toHaveLength(1);

    await createIssue(adminB, wsB, teamB, "期限切れのあいだの課題");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(githubMock.issues.some((issue) => issue.title === "期限切れのあいだの課題")).toBe(false);

    const renewed = await adminB.request.put("/api/github/connection", { params: { ws: wsB }, headers: CLIENT, data: { token: B1, owner: "octo-user", expiresAt: null } });
    expect(renewed.status(), await renewed.text()).toBe(200);
    expect(await getConnection(adminB, wsB)).toMatchObject({ status: "active", expiresAt: null });
    await waitMockIssue("acme/conn-other", "期限切れのあいだの課題");
  });

  test("接続を外すと disconnect が残り、紐づけは残って同期だけが止まり、Webhook は受け付けない", async () => {
    const connection = await getConnection(adminA, wsA);
    const del = await adminA.request.delete("/api/github/connection", { params: { ws: wsA }, headers: CLIENT });
    expect(del.status(), await del.text()).toBe(200);
    const disconnected = await getConnection(adminA, wsA);
    expect(disconnected).toMatchObject({ source: null, status: null, login: null, tokenLast4: null, webhookUrl: `${origin}/api/github/webhook/${idA}` });
    expect(disconnected.webhookSecret).toBeUndefined();
    const entries = await auditEntries(adminA, wsA, "github.disconnect");
    expect(entries).toHaveLength(1);
    expect(JSON.parse(entries[0].data)).toEqual({ login: "sen-bot", owner: "acme" });
    expectNoTokens(JSON.stringify(entries));
    // 二重に外すと 404（監査は増えない）
    expect((await adminA.request.delete("/api/github/connection", { params: { ws: wsA }, headers: CLIENT })).status()).toBe(404);
    expect(await auditEntries(adminA, wsA, "github.disconnect")).toHaveLength(1);

    // 設定が無いあいだも、連携済みのリポジトリは画面で外せるように読み込む。GitHub 側の hook は消さない
    expect((await bootstrap(adminA, wsA)).githubRepos).toHaveLength(1);
    expect(githubMock.hooks.filter((hook) => hook.fullName === "acme/conn-widgets")).toHaveLength(1);
    const ping = JSON.stringify({ zen: "x" });
    expect((await deliver(adminA, `/api/github/webhook/${idA}`, "ping", ping, connection.webhookSecret!)).status()).toBe(401);
    const status = (await (await adminA.request.get("/api/github/status", { params: { ws: wsA } })).json()) as GitHubStatus;
    expect(status.enabled).toBe(false);

    // 接続の無いあいだ、課題を作っても GitHub へ要求しない
    const before = githubMock.requests.length;
    await createIssue(adminA, wsA, teamA, "接続が無いあいだの課題");
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(githubMock.requests.length).toBe(before);

    // 登録し直すと、残っていた紐づけがそのまま見える。接続のやり直しは connect として残る（token_replace は増えない）。
    // webhook の secret は残っているので、既存の hook がそのまま使える
    const again = await adminA.request.put("/api/github/connection", { params: { ws: wsA }, headers: CLIENT, data: { token: A3, owner: "acme", expiresAt: null } });
    expect(again.status(), await again.text()).toBe(200);
    const data = await bootstrap(adminA, wsA);
    expect(data.githubRepos).toHaveLength(1);
    expect(data.githubLinks.length).toBeGreaterThan(0);
    expect(await auditEntries(adminA, wsA, "github.connect")).toHaveLength(2);
    // token_replace はここまでに 2 件（差し替え 2 回）。つなぎ直しでは増えない
    expect(await auditEntries(adminA, wsA, "github.token_replace")).toHaveLength(2);
    expect(((await again.json()) as GitHubConnection).webhookSecret).toBe(connection.webhookSecret);
  });
});

// 環境変数の対象（github-e2e）の接続を表に登録して外しても、環境変数のトークンに戻らない。
// github-e2e はこのテストが作り、終わりに消す（github.spec.ts が、まっさらな github-e2e を作れるように）。
test.describe.serial("鍵が変わったあとの Webhook secret の置き換え", () => {
  test.describe.configure({ timeout: 90_000 });

  const T1 = "github_pat_e2e_rekey_1111";
  const T2 = "github_pat_e2e_rekey_2222";
  const T3 = "github_pat_e2e_rekey_3333";
  let server: Server | undefined;
  let context: BrowserContext | undefined;
  let admin: Page;
  let ws = "";
  let wsId = "";
  let teamId = "";

  test.beforeAll(async ({ browser }) => {
    resetGitHubMock();
    for (const token of [T1, T2, T3]) githubMock.validTokens.add(token);
    addGitHubRepo("acme/rekey-widgets", { id: 5401 });
    server = await startGitHubMock();
    context = await browser.newContext();
    admin = await context.newPage();
    await devSignIn(admin, { name: "鍵替え 管理者" });
    const created = await admin.request.post("/api/workspaces", { headers: CLIENT, data: { name: `鍵替え ${Date.now()}` } });
    expect(created.ok(), await created.text()).toBeTruthy();
    ws = ((await created.json()) as { workspaceKey: string }).workspaceKey;
    const boot = await bootstrap(admin, ws);
    wsId = boot.workspace.id;
    teamId = boot.teams[0].id;
  });

  test.afterAll(async () => {
    await admin?.request.delete(`/api/github/repos/${teamId}`, { params: { ws }, headers: CLIENT }).catch(() => undefined);
    await context?.close();
    await new Promise<void>((resolve, reject) => server?.close((err) => (err ? reject(err) : resolve())) ?? resolve());
  });

  const put = (token: string) => admin.request.put("/api/github/connection", { params: { ws }, headers: CLIENT, data: { token, owner: "acme", expiresAt: null } });
  const corrupt = async () => {
    const res = await admin.request.post("/api/dev/github/corrupt-webhook-secret", { params: { ws }, headers: CLIENT, data: {} });
    expect(res.status(), await res.text()).toBe(200);
    expect(await res.json()).toEqual({ corrupted: 1 });
  };

  test("secret を読めなくなっても、置き換えると自動の hook に新しい secret が届き、その secret の配送が通る", async () => {
    expect((await put(T1)).status()).toBe(200);
    const linked = await admin.request.post("/api/github/repos", { params: { ws }, headers: CLIENT, data: { teamId, repo: "acme/rekey-widgets" } });
    expect(linked.status(), await linked.text()).toBe(200);
    const before = (await getConnection(admin, ws)).webhookSecret!;
    expect(githubMock.hooks.find((h) => h.fullName === "acme/rekey-widgets")?.secret).toBe(before);

    await corrupt();
    expect((await getConnection(admin, ws)).status).toBe("invalid");

    expect((await put(T2)).status()).toBe(200);
    const connection = await getConnection(admin, ws);
    expect(connection.status).toBe("active");
    expect(connection.webhookSecret).not.toBe(before);
    expect(githubMock.hooks.find((h) => h.fullName === "acme/rekey-widgets")?.secret).toBe(connection.webhookSecret);
    expect((await bootstrap(admin, ws)).githubRepos[0].hook).toBe("auto");

    const ping = JSON.stringify({ zen: "ok", hook_id: 1 });
    const url = `/api/github/webhook/${wsId}`;
    expect((await deliver(admin, url, "ping", ping, connection.webhookSecret!)).status()).toBe(200);
    expect((await deliver(admin, url, "ping", ping, before)).status()).toBe(401);
  });

  test("hook の secret を更新できなければ手動に切り替わり、その変更が同期で配信される", async () => {
    await corrupt();
    githubMock.hookUpdateStatus = 403;
    const lastSyncId = (await bootstrap(admin, ws)).lastSyncId;
    expect((await put(T3)).status()).toBe(200);
    githubMock.hookUpdateStatus = 200;
    expect((await getConnection(admin, ws)).status).toBe("active");

    const boot = await bootstrap(admin, ws);
    expect(boot.githubRepos[0].hook).toBe("manual");
    const sync = await admin.request.get("/api/sync", { params: { ws, after: String(lastSyncId) } });
    expect(sync.ok(), await sync.text()).toBeTruthy();
    const { changes } = (await sync.json()) as { changes: { entity: string; entityId: string }[] };
    expect(changes.some((c) => c.entity === "githubRepo" && c.entityId === teamId), JSON.stringify(changes)).toBe(true);
  });
});

test.describe.serial("環境変数のワークスペースで接続を外す", () => {
  test.describe.configure({ timeout: 90_000 });

  let server: Server | undefined;
  let context: BrowserContext | undefined;
  let admin: Page;
  let email = "";
  let ws = "";
  let teamId = "";
  let linked = false;

  test.beforeAll(async ({ browser }) => {
    resetGitHubMock();
    for (const token of [A1, A2]) githubMock.validTokens.add(token);
    addGitHubRepo("acme/env-widgets", { id: 5301 });
    server = await startGitHubMock();
    context = await browser.newContext();
    admin = await context.newPage();
    email = await devSignIn(admin, { name: "環境変数 管理者" });
    const created = await admin.request.post("/api/workspaces", { headers: CLIENT, data: { name: "GitHub E2E" } });
    expect(created.ok(), await created.text()).toBeTruthy();
    ws = ((await created.json()) as { workspaceKey: string }).workspaceKey;
    expect(ws, `url_key が github-e2e ではありません（実際は ${ws}）。github.spec.ts より先に実行してください`).toBe("github-e2e");
    teamId = (await bootstrap(admin, ws)).teams[0].id;
  });

  test.afterAll(async () => {
    // github-e2e を元の環境変数だけで動く状態に戻す：連携を外し、アカウントごとワークスペース（と接続の行）を消す
    try {
      if (linked) await admin.request.delete(`/api/github/repos/${teamId}`, { params: { ws }, headers: CLIENT });
      const preview = (await (await admin.request.get("/api/me/deletion")).json()) as AccountDeletionPreview;
      const res = await admin.request.delete("/api/me", {
        headers: { ...CLIENT, origin: new URL(test.info().project.use.baseURL!).origin },
        data: { confirmEmail: email, workspaces: preview.workspaces.flatMap(({ id, outcome }) => (outcome === "blocked" ? [] : [{ id, outcome }])) },
      });
      expect(res.ok(), await res.text()).toBeTruthy();
    } finally {
      await context?.close();
      await new Promise<void>((resolve, reject) => server?.close((err) => (err ? reject(err) : resolve())) ?? resolve());
    }
  });

  test("表の接続を外すと、環境変数のトークンには戻らず同期が止まる。つなぎ直すと connect が残って同期が戻る", async () => {
    // 環境変数で動いている（表に行が無い）
    expect(await getConnection(admin, ws)).toMatchObject({ source: "env", status: "active" });
    const envLink = await admin.request.post("/api/github/repos", { params: { ws }, headers: CLIENT, data: { teamId, repo: "acme/env-widgets" } });
    expect(envLink.status(), await envLink.text()).toBe(200);
    linked = true;
    await createIssue(admin, ws, teamId, "環境変数で同期");
    await waitMockIssue("acme/env-widgets", "環境変数で同期");
    expect(githubMock.requests.some((item) => item.method === "POST" && item.path === "/repos/acme/env-widgets/issues" && item.token === GITHUB_TOKEN)).toBe(true);

    // 表に登録して、外す
    const put = await admin.request.put("/api/github/connection", { params: { ws }, headers: CLIENT, data: { token: A1, owner: "acme", expiresAt: null } });
    expect(put.status(), await put.text()).toBe(200);
    const secret = ((await put.json()) as GitHubConnection).webhookSecret;
    expect(await auditEntries(admin, ws, "github.connect")).toHaveLength(1);
    const del = await admin.request.delete("/api/github/connection", { params: { ws }, headers: CLIENT });
    expect(del.status(), await del.text()).toBe(200);

    // 未接続になる（環境変数の接続としても見えない）。状態も無効、連携済みのリポジトリは読める
    const disconnected = await getConnection(admin, ws);
    expect(disconnected).toMatchObject({ source: null, status: null, login: null, owner: null, tokenLast4: null });
    expect(disconnected.webhookSecret).toBeUndefined();
    const status = (await (await admin.request.get("/api/github/status", { params: { ws } })).json()) as GitHubStatus;
    expect(status.enabled).toBe(false);
    expect((await bootstrap(admin, ws)).githubRepos).toHaveLength(1);

    // 環境変数のトークンで GitHub に書き続けない
    const before = githubMock.requests.length;
    await createIssue(admin, ws, teamId, "外したあとの課題");
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(githubMock.requests.length).toBe(before);
    expect(githubMock.issues.some((issue) => issue.title === "外したあとの課題")).toBe(false);
    expect(await auditEntries(admin, ws, "github.disconnect")).toHaveLength(1);

    // つなぎ直す：初回と同じ connect（token_replace ではない）。secret は残り、同期が戻る
    const again = await admin.request.put("/api/github/connection", { params: { ws }, headers: CLIENT, data: { token: A2, owner: "acme", expiresAt: null } });
    expect(again.status(), await again.text()).toBe(200);
    expect(((await again.json()) as GitHubConnection).webhookSecret).toBe(secret);
    expect(await auditEntries(admin, ws, "github.connect")).toHaveLength(2);
    expect(await auditEntries(admin, ws, "github.token_replace")).toHaveLength(0);
    await createIssue(admin, ws, teamId, "つなぎ直したあとの課題");
    await waitMockIssue("acme/env-widgets", "つなぎ直したあとの課題");
    const created = githubMock.requests.filter((item) => item.method === "POST" && item.path === "/repos/acme/env-widgets/issues" && item.token === A2);
    expect(created.length).toBeGreaterThan(0);
  });

  test("表のトークンに移っても、古い受け口は環境変数の secret の配送を受け付ける。接続を外すと捨てる", async () => {
    // 前のテストの終わりで、表のトークンに移っている。既存の hook は古い受け口のまま
    expect(await getConnection(admin, ws)).toMatchObject({ source: "table" });
    const repo = githubMock.repos.get("acme/env-widgets")!;
    const issueAt = (number: number, title: string) => {
      const at = new Date().toISOString();
      githubMock.issues.push({
        id: githubMock.nextIssueId++, number, fullName: "acme/env-widgets", title, body: "", state: "open", state_reason: null,
        labels: [], assignees: [], created_at: at, updated_at: at, user: { login: "someone" },
      });
      return JSON.stringify({ action: "opened", issue: { number }, repository: { id: repo.id, full_name: "acme/env-widgets" }, sender: { login: "someone" } });
    };
    const legacy = "/api/github/webhook";
    const accepted = issueAt(91, "古い受け口から届いた課題");
    expect((await deliver(admin, legacy, "issues", accepted, ENV_SECRET)).status()).toBe(202);
    await expect.poll(async () => (await bootstrap(admin, ws)).issues.some((issue) => issue.title === "古い受け口から届いた課題"), { timeout: 15_000 }).toBe(true);

    const del = await admin.request.delete("/api/github/connection", { params: { ws }, headers: CLIENT });
    expect(del.status(), await del.text()).toBe(200);
    const dropped = issueAt(92, "外したあとに届いた課題");
    expect((await deliver(admin, legacy, "issues", dropped, ENV_SECRET)).status()).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect((await bootstrap(admin, ws)).issues.some((issue) => issue.title === "外したあとに届いた課題")).toBe(false);

    // 解除中の配送がキューに入っていないことを確かめる：つなぎ直して同期を流したあとも、Issue 92 の取得要求が出ない
    const reput = await admin.request.put("/api/github/connection", { params: { ws }, headers: CLIENT, data: { token: A2, owner: "acme", expiresAt: null } });
    expect(reput.status(), await reput.text()).toBe(200);
    await createIssue(admin, ws, teamId, "解除の確認のあとの課題");
    await waitMockIssue("acme/env-widgets", "解除の確認のあとの課題");
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(githubMock.requests.some((item) => item.method === "GET" && item.path === "/repos/acme/env-widgets/issues/92")).toBe(false);
  });
});

async function adminWithWorkspace(browser: Browser, contexts: BrowserContext[], name: string): Promise<{ page: Page; ws: string }> {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await devSignIn(page, { name });
  const created = await page.request.post("/api/workspaces", { headers: CLIENT, data: { name: `${name} ${Date.now()}` } });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { workspaceKey: ws } = (await created.json()) as { workspaceKey: string };
  return { page, ws };
}

async function getConnection(page: Page, ws: string): Promise<GitHubConnection> {
  const res = await page.request.get("/api/github/connection", { params: { ws } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as GitHubConnection;
}

async function bootstrap(page: Page, ws: string): Promise<BootstrapPayload> {
  const res = await page.request.get("/api/bootstrap", { params: { ws } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as BootstrapPayload;
}

async function auditEntries(page: Page, ws: string, action?: AuditAction): Promise<AuditEntry[]> {
  const res = await page.request.get("/api/dev/audit-logs", { params: { ws, ...(action ? { action } : {}), limit: "200" } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return ((await res.json()) as { entries: AuditEntry[] }).entries;
}

async function auditActions(page: Page, ws: string): Promise<AuditAction[]> {
  return (await auditEntries(page, ws)).map((entry) => entry.action);
}

async function createIssue(page: Page, ws: string, teamId: string, title: string): Promise<void> {
  const res = await page.request.post("/api/mutate", {
    params: { ws },
    headers: CLIENT,
    data: { ops: [{ clientId: randomUUID(), mutation: { type: "issue.create", args: { id: randomUUID(), teamId, title, description: "本文" } } }] },
  });
  const text = await res.text();
  expect(res.ok(), text).toBeTruthy();
  expect((JSON.parse(text) as { results: { ok: boolean }[] }).results[0]?.ok, text).toBe(true);
}

async function waitMockIssue(fullName: string, title: string) {
  await expect
    .poll(() => githubMock.issues.some((issue) => issue.fullName === fullName && issue.title === title), { timeout: 20_000 })
    .toBe(true);
  return githubMock.issues.find((issue) => issue.fullName === fullName && issue.title === title)!;
}

async function deliver(page: Page, url: string, event: string, body: string, secret: string | null) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-github-event": event,
    "x-github-delivery": randomUUID(),
  };
  if (secret !== null) headers["x-hub-signature-256"] = await githubSignature(secret, body);
  return page.request.post(url, { headers, data: body });
}

function expectNoTokens(text: string) {
  for (const token of ALL_TOKENS) expect(text).not.toContain(token);
}
