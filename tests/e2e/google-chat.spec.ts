import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { setTimeout } from "node:timers/promises";
import { expect, test, type Page } from "@playwright/test";
import type { BootstrapPayload, GoogleChatListResponse, IssuePatch, MutateResponse, Mutation, Team, WorkflowState } from "../../shared/types";
import {
  applyRetry,
  buildChatMessage,
  classifyChatResponse,
  maskWebhookUrl,
  MAX_MESSAGE_BYTES,
  mergePending,
  nextRetryAt,
  paceDecision,
  removeSentEvents,
  SEND_INTERVAL_MS,
  summarizeEvents,
  validateWebhookUrl,
  webhookSpaceId,
  type ChatEvent,
} from "../../worker/google-chat/batch";
import { googleChatRequests, mockWebhookUrl, resetGoogleChatMock, setGoogleChatResponse, startGoogleChatMock } from "./google-chat-mock";
import { inviteByEmail, joinByInvite, signupViaUi, uniqueEmail } from "./helpers";

const webhookUrl = "https://chat.googleapis.com/v1/spaces/sen/messages?key=secret-key&token=secret-abcdef";

test("Webhook URL は Google Chat または指定したテスト用オリジンだけを許可する", () => {
  expect(validateWebhookUrl(webhookUrl)).toBe(webhookUrl);
  for (const invalid of [
    webhookUrl.replace("https:", "http:"),
    webhookUrl.replace("chat.googleapis.com", "example.com"),
    webhookUrl.replace("/spaces/", "/rooms/"),
    webhookUrl.replace("key=secret-key&", ""),
    webhookUrl.replace("&token=secret-abcdef", ""),
    webhookUrl.padEnd(2001, "a"),
  ]) {
    expect(validateWebhookUrl(invalid)).toBeNull();
  }
  const mockUrl = mockWebhookUrl("sen");
  expect(validateWebhookUrl(mockUrl)).toBeNull();
  expect(validateWebhookUrl(mockUrl, "http://example.com")).toBeNull();
  expect(validateWebhookUrl(mockUrl, new URL(mockUrl).origin)).toBe(mockUrl);
});

test("Webhook URL の表示は token の末尾 6 文字だけを含む", () => {
  expect(maskWebhookUrl(webhookUrl)).toBe("…abcdef");
});

test("Webhook の送信間隔に使うスペース ID は URL のパスから取る", () => {
  expect(webhookSpaceId(webhookUrl)).toBe("sen");
  expect(webhookSpaceId(webhookUrl.replace("secret-abcdef", "another-token"))).toBe("sen");
  expect(webhookSpaceId(mockWebhookUrl("another-space"))).toBe("another-space");
  expect(webhookSpaceId(webhookUrl.replace("/messages", "/members"))).toBeNull();
  expect(webhookSpaceId("URL ではない")).toBeNull();
});

const created: ChatEvent = { kind: "created", actorId: "actor", via: null, at: 1000, data: {} };
const state: ChatEvent = { kind: "state", actorId: "actor", via: null, at: 1200, data: { from: "todo", to: "doing" } };
const batch = { workspaceId: "workspace", teamId: "team", issueId: "issue", events: [created] };
const batchOptions = { windowMs: 300, maxWaitMs: 1000 };

test("通知のまとめは待機時間に上限があり、最新 50 件を保持する", () => {
  const first = mergePending(null, batch, 1000, batchOptions, "first");
  expect(first).toMatchObject({ firstAt: 1000, nextAt: 1300, attempts: 0, events: [created] });
  const second = mergePending(first, { ...batch, events: [state] }, 1200, batchOptions, "second");
  expect(second).toMatchObject({ firstAt: 1000, nextAt: 1500, attempts: 0, events: [created, state] });
  const more = Array.from({ length: 49 }, (_, index) => ({ ...state, at: 1900 + index }));
  const third = mergePending(second, { ...batch, events: more }, 1900, batchOptions, "third");
  expect(third).toMatchObject({ firstAt: 1000, nextAt: 2000, attempts: 0 });
  expect(third.events).toEqual([state, ...more]);
  expect(third.dropped).toBe(1);

  const retrying = { ...first, attempts: 1, nextAt: 32_000 };
  const laterState = { ...state, at: 2500 };
  const mergedRetry = mergePending(retrying, { ...batch, events: [laterState] }, 2500, batchOptions, "retry");
  expect(mergedRetry).toMatchObject({ firstAt: 1000, nextAt: 32_000, attempts: 1, events: [created, laterState] });
});

test("送信済みの出来事は同じ内容の重複も 1 件ずつ取り除く", () => {
  const sending = mergePending(null, { ...batch, events: [created, { ...created }] }, 1000, batchOptions, "sending");
  const current = mergePending(sending, { ...batch, events: [{ ...created }, state] }, 1200, batchOptions, "pending");
  const remaining = removeSentEvents(current, sending.events);
  expect(remaining?.events).toEqual([created, state]);
  expect(removeSentEvents(current, current.events)).toBeNull();
});

test("送信中に出来事が増えても再試行回数が進み、待機時間を確保する", () => {
  const failed = { ...mergePending(null, batch, 1000, batchOptions, "failed"), attempts: 1 };
  const current = mergePending(failed, { ...batch, events: [state] }, 1400, batchOptions, "current");
  expect(applyRetry(current, failed, 32_000)).toEqual({ ...current, nextAt: 32_000, attempts: 2 });
  const later = { ...current, nextAt: 40_000 };
  expect(applyRetry(later, failed, 32_000)).toEqual({ ...later, attempts: 2 });
  expect(applyRetry(failed, failed, 32_000)).toEqual({ ...failed, nextAt: 32_000, attempts: 2 });
});

test("再試行を使い切ると、失敗した分を取り除き残りを残す", () => {
  const failed = { ...mergePending(null, batch, 1000, batchOptions, "failed"), attempts: 5 };
  const current = mergePending(failed, { ...batch, events: [state] }, 1400, batchOptions, "current");
  expect(applyRetry(current, failed, null)).toEqual({ ...current, events: [state], attempts: 0 });
  expect(applyRetry({ ...current, events: [created] }, failed, null)).toBeNull();
  expect(applyRetry(failed, failed, null)).toBeNull();
});

test("上限で省いた件数は再試行に引き継ぎ、完了した分を差し引く", () => {
  const oldEvents = Array.from({ length: 52 }, (_, at) => ({ ...created, at }));
  const newEvents = Array.from({ length: 53 }, (_, index) => ({ ...state, at: 100 + index }));
  const sending = mergePending(null, { ...batch, events: oldEvents }, 1000, batchOptions, "sending");
  expect(sending.dropped).toBe(2);

  // 送信済みの行と同じ内容でも、送信中に追加した出来事は次回分に残す。
  const duplicate = sending.events[0];
  const overlapping = mergePending(sending, { ...batch, events: [duplicate] }, 1200, batchOptions, "overlapping");
  expect(removeSentEvents(overlapping, sending.events, sending.dropped)).toMatchObject({ events: [duplicate], dropped: 0 });

  const current = mergePending(overlapping, { ...batch, events: newEvents }, 1300, batchOptions, "current");
  expect(current.dropped).toBe(56);
  expect(applyRetry(current, sending, 31_000)).toMatchObject({ dropped: 56, attempts: 1 });
  const remaining = { events: newEvents.slice(-50), dropped: 4, attempts: 0 };
  expect(removeSentEvents(current, sending.events, sending.dropped)).toMatchObject(remaining);
  expect(applyRetry(current, sending, null)).toMatchObject(remaining);
});

test("応答を分類し、再試行は 5 回で打ち切る", () => {
  expect(classifyChatResponse(200)).toBe("ok");
  for (const status of [404, 400, 403]) expect(classifyChatResponse(status)).toBe("disable");
  for (const status of [429, 500, null]) expect(classifyChatResponse(status)).toBe("retry");
  expect(Array.from({ length: 6 }, (_, attempt) => nextRetryAt(attempt, 1000))).toEqual([
    31_000, 121_000, 601_000, 3_601_000, 21_601_000, null,
  ]);
});

test("Webhook の送信は次回送信可能な時刻まで待つ", () => {
  const sentAt = 1000;
  const nextAllowedAt = sentAt + SEND_INTERVAL_MS;
  expect(paceDecision(null, sentAt)).toBeNull();
  expect(paceDecision(nextAllowedAt, nextAllowedAt - 1)).toBe(nextAllowedAt);
  expect(paceDecision(nextAllowedAt, nextAllowedAt)).toBeNull();
  expect(paceDecision(nextAllowedAt, nextAllowedAt + 1)).toBeNull();
  expect(paceDecision(sentAt + 30_000, nextAllowedAt)).toBe(sentAt + 30_000);
});

test("課題カードに経由元とエスケープ済みの本文、課題へのリンクが入る", () => {
  const lines = summarizeEvents([
    { kind: "created", actorName: "花子", via: "Claude" },
    { kind: "comment", actorName: "太郎", via: null, comment: "<確認> & 返信" },
  ]);
  expect(lines).toEqual(["花子（Claude 経由） が課題を作成", "太郎 がコメント：<確認> & 返信"]);
  const issueUrl = "https://sen.example/workspace/issue/DEF-42";
  const message = buildChatMessage({
    identifier: "DEF-42", title: "カードの確認", teamName: "開発", stateName: "未着手",
    assigneeName: null, lines, issueUrl, threadKey: "issue-uuid",
  });
  expect(message.thread.threadKey).toBe("issue-uuid");
  const card = message.cardsV2[0].card;
  expect(card.header.title).toBe("DEF-42 カードの確認");
  const widgets = card.sections[0].widgets;
  expect(widgets.find((widget) => widget.textParagraph)?.textParagraph?.text).toBe(
    "花子（Claude 経由） が課題を作成<br>太郎 がコメント：&lt;確認&gt; &amp; 返信",
  );
  expect(widgets.find((widget) => widget.buttonList)?.buttonList?.buttons).toEqual([
    { text: "Sen で開く", onClick: { openLink: { url: issueUrl } } },
  ]);
});

test("絵文字のコメントが 50 件あっても先頭の変更を残してバイト数を制限する", () => {
  const lines = summarizeEvents(Array.from({ length: 50 }, (_, index) => ({
    kind: "comment" as const,
    actorName: String(index + 1).padStart(2, "0") + "名".repeat(38),
    via: null,
    comment: "😀".repeat(140),
  })));
  const message = buildChatMessage({
    identifier: "DEF-42", title: "通知の確認", teamName: "開発", stateName: "未着手",
    assigneeName: null, lines, omittedBefore: 7, issueUrl: "https://sen.example/workspace/issue/DEF-42", threadKey: "issue-uuid",
  });
  expect(new TextEncoder().encode(JSON.stringify(message)).length).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
  const widgets = message.cardsV2[0].card.sections[0].widgets;
  const paragraph = widgets.find((widget) => widget.textParagraph)?.textParagraph?.text ?? "";
  const kept = paragraph.split("<br>");
  const summary = kept.pop();
  expect(kept.length).toBeGreaterThan(0);
  expect(kept.length).toBeLessThan(lines.length);
  expect(kept).toEqual(lines.slice(0, kept.length));
  expect(summary).toBe(`ほか ${lines.length - kept.length + 7} 件の変更`);
  expect(message.text).toBe(`DEF-42 通知の確認：${lines[0]}（ほか 56 件）`);
});

test("本文にすべての行が収まっても上限で省いた件数を表示する", () => {
  const message = buildChatMessage({
    identifier: "DEF-42", title: "通知の確認", teamName: "開発", stateName: "未着手", assigneeName: null,
    lines: ["課題を作成"], omittedBefore: 2, issueUrl: "https://sen.example/workspace/issue/DEF-42", threadKey: "issue-uuid",
  });
  const widgets = message.cardsV2[0].card.sections[0].widgets;
  expect(widgets.find((widget) => widget.textParagraph)?.textParagraph?.text).toBe("課題を作成<br>ほか 2 件の変更");
});

test("先頭の変更だけでバイト上限を超えるときは文字の途中で切らない", () => {
  const issueUrl = `https://sen.example/${"a".repeat(200)}/issue/DEF-42`;
  const message = buildChatMessage({
    identifier: "DEF-42", title: "題".repeat(201), teamName: "組".repeat(101), stateName: "状".repeat(101),
    assigneeName: "名".repeat(101), lines: ["😀<&".repeat(3000), "後続の変更"], issueUrl, threadKey: "issue-uuid",
  });
  expect(new TextEncoder().encode(JSON.stringify(message)).length).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
  const card = message.cardsV2[0].card;
  expect(card.header).toEqual({ title: `DEF-42 ${"題".repeat(200)}`, subtitle: "組".repeat(100) });
  expect(card.sections[0].widgets).toEqual([
    { decoratedText: { topLabel: "ステータス", text: "状".repeat(100) } },
    { decoratedText: { topLabel: "担当者", text: "名".repeat(100) } },
    { textParagraph: { text: expect.stringMatching(/^(?:😀|&lt;|&amp;)+…<br>ほか 1 件の変更$/u) } },
    { buttonList: { buttons: [{ text: "Sen で開く", onClick: { openLink: { url: issueUrl } } }] } },
  ]);
  expect(message.text).toMatch(/：[😀<&]+…（ほか 1 件）$/u);
});

test.describe.serial("Google Chat 連携の設定と送信", () => {
  const spaceId = "sen-e2e";
  const issueId = randomUUID();
  const adminName = "管理 花子";
  let server: Server | undefined;
  let page: Page;
  let ws: string;
  let team: Team;
  let meId: string;
  let todo: WorkflowState;
  let doing: WorkflowState;

  const query = () => `?ws=${encodeURIComponent(ws)}`;
  const settingsPath = () => `/${ws}/settings/team/${team.id}`;
  const hooksPath = () => `/api/google-chat${query()}`;
  const toast = (message: string) => page.getByTestId("toast").filter({ hasText: message });

  async function bootstrap(): Promise<BootstrapPayload> {
    const response = await page.request.get(`/api/bootstrap${query()}`);
    expect(response.ok()).toBe(true);
    return response.json();
  }

  async function readHooks(): Promise<string> {
    const response = await page.request.get(hooksPath());
    expect(response.ok()).toBe(true);
    return response.text();
  }

  async function hook() {
    const { hooks } = JSON.parse(await readHooks()) as GoogleChatListResponse;
    return hooks.find((item) => item.teamId === team.id);
  }

  async function mutate(mutation: Mutation) {
    const started = performance.now();
    const response = await page.request.post(`/api/mutate${query()}`, {
      headers: { "x-sen-client": "1" },
      data: { ops: [{ clientId: randomUUID(), mutation }] },
    });
    const elapsed = performance.now() - started;
    expect(response.ok()).toBe(true);
    const { results } = (await response.json()) as MutateResponse;
    expect(results[0]?.ok, results[0]?.error).toBe(true);
    return elapsed;
  }

  const updateIssue = (patch: IssuePatch) => mutate({ type: "issue.update", args: { id: issueId, patch } });
  const comment = (body: string) => mutate({ type: "comment.create", args: { id: randomUUID(), issueId, body } });

  async function waitForRequests(count: number) {
    await expect.poll(() => googleChatRequests().length).toBe(count);
    return googleChatRequests()[count - 1];
  }

  function issueCard(body: unknown) {
    const message = body as ReturnType<typeof buildChatMessage>;
    expect(message.thread.threadKey).toBe(issueId);
    const card = message.cardsV2[0].card;
    const widgets = card.sections[0].widgets;
    return {
      title: card.header.title,
      paragraph: widgets.find((widget) => widget.textParagraph)?.textParagraph?.text,
      button: widgets.find((widget) => widget.buttonList)?.buttonList?.buttons[0],
    };
  }

  async function expectNoMoreRequests(count: number) {
    await setTimeout(3000);
    expect(googleChatRequests()).toHaveLength(count);
  }

  test.beforeAll(async ({ browser }) => {
    server = await startGoogleChatMock();
    const context = await browser.newContext();
    page = await context.newPage();
    ({ ws } = await signupViaUi(page, { name: adminName, workspace: "Google Chat E2E" }));
    const data = await bootstrap();
    [team] = data.teams;
    meId = data.me.id;
    const teamStates = data.states.filter((item) => item.teamId === team.id);
    const unstarted = teamStates.find((item) => item.type === "unstarted");
    const started = teamStates.find((item) => item.type === "started");
    if (!unstarted || !started) throw new Error("テストに必要なワークフローのステータスが見つかりません");
    todo = unstarted;
    doing = started;
  });

  test.beforeEach(() => resetGoogleChatMock());

  test.afterAll(async () => {
    try {
      await page?.context().close();
    } finally {
      const mockServer = server;
      if (mockServer) await new Promise<void>((resolve, reject) => mockServer.close((err) => err ? reject(err) : resolve()));
    }
  });

  test("URL が空なら登録できず、不正な URL はエラーを表示する", async () => {
    await page.goto(settingsPath());
    await expect(page.getByTestId("google-chat-section")).toBeVisible();
    const save = page.getByTestId("google-chat-save");
    await expect(save).toHaveText("登録");
    await expect(save).toBeDisabled();
    await page.getByTestId("google-chat-url").fill("https://example.com/hook");
    await save.click();
    await expect(toast("Google Chat の Webhook URL を入力してください（https://chat.googleapis.com/v1/spaces/… の形）")).toBeVisible();
    await expect(page.getByTestId("google-chat-url-tail")).toHaveCount(0);
    expect(await hook()).toBeUndefined();
  });

  test("登録すると URL の末尾と通知の初期値が表示される", async () => {
    const url = mockWebhookUrl(spaceId);
    await page.getByTestId("google-chat-url").fill(url);
    await page.getByTestId("google-chat-save").click();
    await expect(page.getByTestId("google-chat-url-tail")).toHaveText("…en-e2e");
    for (const event of ["created", "state", "assignee"]) {
      await expect(page.getByTestId(`google-chat-event-${event}`)).toBeChecked();
    }
    for (const event of ["comment", "urgent"]) {
      await expect(page.getByTestId(`google-chat-event-${event}`)).not.toBeChecked();
    }
    const response = await readHooks();
    expect(JSON.parse(response)).toMatchObject({ hooks: [{ teamId: team.id, urlTail: "…en-e2e", events: ["created", "state", "assignee"] }] });
    expect(response).not.toContain(url);
    expect(response).not.toContain("e2e-key");
    expect(response).not.toContain(`e2e-token-${spaceId}`);
  });

  test("テスト送信は指定のスペースにテスト用カードを送る", async () => {
    await page.getByTestId("google-chat-test").click();
    await expect(toast("テスト送信しました")).toBeVisible();
    const request = await waitForRequests(1);
    expect(request.path).toBe(`/v1/spaces/${spaceId}/messages`);
    expect(new URLSearchParams(request.search).get("messageReplyOption")).toBe("REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD");
    expect(request.body).toMatchObject({
      thread: { threadKey: "sen-test" },
      cardsV2: [{ card: { header: { title: "Sen からのテスト送信" } } }],
    });
  });

  test("課題の作成はまとめの待機後に課題へのリンク付きで届く", async () => {
    const title = "Google Chat 通知の確認";
    const startedAt = Date.now();
    await mutate({ type: "issue.create", args: { id: issueId, teamId: team.id, stateId: todo.id, title, priority: 1 } });
    const issue = (await bootstrap()).issues.find((item) => item.id === issueId);
    expect(issue?.number).toBeGreaterThan(0);
    const identifier = `${team.key}-${issue?.number}`;
    const request = await waitForRequests(1);
    expect(request.at - startedAt).toBeGreaterThanOrEqual(1500);
    const card = issueCard(request.body);
    expect(card.title).toBe(`${identifier} ${title}`);
    expect(card.paragraph).toContain("課題を作成");
    expect(card.button?.text).toBe("Sen で開く");
    expect(card.button?.onClick.openLink.url.endsWith(`/${ws}/issue/${identifier}`)).toBe(true);
    await page.goto(`/${ws}/issue/${identifier}`);
    await expect(page.getByText(`${adminName}が課題を作成しました`)).toBeVisible();
  });

  test("続けて変えたステータスと担当者は同じ課題の通知 1 通にまとまる", async () => {
    await updateIssue({ stateId: doing.id });
    await updateIssue({ assigneeId: meId });
    const { paragraph } = issueCard((await waitForRequests(1)).body);
    const lines = paragraph?.split("<br>");
    expect(lines).toHaveLength(2);
    expect(lines).toEqual(expect.arrayContaining([
      `${adminName} がステータスを「${todo.name}」→「${doing.name}」に変更`,
      `${adminName} が担当者を「未割り当て」→「${adminName}」に変更`,
    ]));
    await expectNoMoreRequests(1);
  });

  test("コメントの通知は設定を保存して有効にすると届く", async () => {
    await comment("通知の対象外のコメント");
    await expectNoMoreRequests(0);
    await page.goto(settingsPath());
    const checkbox = page.getByTestId("google-chat-event-comment");
    await checkbox.check();
    await page.getByTestId("google-chat-save").click();
    await expect(toast("保存しました")).toBeVisible();
    await page.reload();
    await expect(checkbox).toBeChecked();
    await comment("通知の対象になったコメント\n\n続きの本文");
    const card = issueCard((await waitForRequests(1)).body);
    expect(card.paragraph).toContain("がコメント：通知の対象になったコメント");
  });

  test("Google Chat の応答が 8 秒かかっても変更 API は 2 秒以内に返る", async () => {
    setGoogleChatResponse(spaceId, { delayMs: 8000 });
    expect(await updateIssue({ assigneeId: null })).toBeLessThanOrEqual(2000);
    const request = await waitForRequests(1);
    expect(issueCard(request.body).paragraph).toContain("担当者");
    setGoogleChatResponse(spaceId, { status: 200 });
    await expect.poll(async () => (await hook())?.lastSentAt ?? 0, { timeout: 15_000 }).toBeGreaterThanOrEqual(request.at);
  });

  test("404 で通知が止まり、テスト送信の成功で再開する", async () => {
    setGoogleChatResponse(spaceId, { status: 404 });
    await updateIssue({ assigneeId: meId });
    await waitForRequests(1);
    await expect.poll(async () => (await hook())?.disabled).toBe(true);
    await page.reload();
    const error = page.getByTestId("google-chat-error");
    await expect(error).toContainText("Webhook URL が無効です");

    setGoogleChatResponse(spaceId, { status: 200 });
    await updateIssue({ assigneeId: null });
    await expectNoMoreRequests(1);
    await page.getByTestId("google-chat-test").click();
    await expect(toast("テスト送信しました")).toBeVisible();
    expect((await waitForRequests(2)).body).toMatchObject({ thread: { threadKey: "sen-test" } });
    await expect(error).toHaveCount(0);
    await updateIssue({ assigneeId: meId });
    expect(issueCard((await waitForRequests(3)).body).paragraph).toContain("担当者");
  });

  test("管理者でないメンバーは連携設定を閲覧できない", async ({ browser }) => {
    const email = uniqueEmail("gchat-member");
    const link = await inviteByEmail(page, ws, email);
    const joined = await joinByInvite(browser, link, { email });
    try {
      expect((await joined.page.request.get(hooksPath())).status()).toBe(403);
      await joined.page.goto(settingsPath());
      await expect(joined.page.getByRole("heading", { name: `チーム：${team.name}` })).toBeVisible();
      await expect(joined.page.getByTestId("google-chat-section")).toHaveCount(0);
    } finally {
      await joined.context.close();
    }
  });

  test("削除を確認すると未登録の表示に戻り、その後の変更は届かない", async () => {
    await page.goto(settingsPath());
    await page.getByTestId("google-chat-delete").click();
    const dialog = page.getByTestId("confirm-dialog");
    await expect(dialog).toContainText("Google Chat 連携を削除しますか？");
    await dialog.getByRole("button", { name: "削除", exact: true }).click();
    await expect(page.getByTestId("google-chat-section")).toBeVisible();
    await expect(page.getByTestId("google-chat-url-tail")).toHaveCount(0);
    await expect(page.getByTestId("google-chat-url")).toHaveValue("");
    await expect(page.getByTestId("google-chat-save")).toHaveText("登録");
    expect(await hook()).toBeUndefined();
    await updateIssue({ assigneeId: null });
    await expectNoMoreRequests(0);
  });

  test("別のタブで連携を削除してから保存すると未登録の表示に戻る", async () => {
    const save = page.getByTestId("google-chat-save");
    const url = page.getByTestId("google-chat-url");
    await url.fill(mockWebhookUrl(spaceId));
    await save.click();
    await expect(save).toHaveText("保存");
    await page.getByTestId("google-chat-event-comment").check();

    const other = await page.context().newPage();
    try {
      await other.goto(settingsPath());
      await other.getByTestId("google-chat-delete").click();
      await other.getByTestId("confirm-dialog").getByRole("button", { name: "削除", exact: true }).click();
      await expect(other.getByTestId("google-chat-save")).toHaveText("登録");
    } finally {
      await other.close();
    }

    const response = page.waitForResponse((result) => result.request().method() === "PUT"
      && new URL(result.url()).pathname === `/api/google-chat/${team.id}`);
    await save.click();
    expect((await response).status()).toBe(404);
    await expect(toast("Google Chat 連携が登録されていません")).toBeVisible();
    await expect(url).toHaveValue("");
    await expect(save).toHaveText("登録");
    await expect(save).toBeDisabled();
    await expect(page.getByTestId("google-chat-event-comment")).not.toBeChecked();
  });
});
