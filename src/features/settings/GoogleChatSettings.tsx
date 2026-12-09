import { useEffect, useRef, useState } from "react";
import { GOOGLE_CHAT_EVENTS } from "../../../shared/constants";
import type { GoogleChatEventKind, GoogleChatHook, GoogleChatListResponse, GoogleChatSaveRequest } from "../../../shared/types";
import { useIsAdmin } from "../../app/hooks";
import { confirmDialog } from "../../components/ConfirmDialog";
import { Button } from "../../components/ui";
import { ApiError, api } from "../../lib/api";
import { formatDateTime } from "../../lib/utils";
import { useData } from "../../store/data";
import { toast } from "../../store/ui";
import { Field, Section } from "./parts";

const DEFAULT_EVENTS = GOOGLE_CHAT_EVENTS.filter((event) => event.defaultEnabled).map((event) => event.kind);

export function GoogleChatSection({ teamId }: { teamId: string }) {
  const isDemo = typeof __SEN_DEMO__ !== "undefined" && __SEN_DEMO__;
  const wsKey = useData((s) => s.workspace?.urlKey ?? "");
  const admin = useIsAdmin();
  if (isDemo || !admin || !wsKey) return null;

  return <GoogleChatForm key={`${wsKey}:${teamId}`} wsKey={wsKey} teamId={teamId} />;
}

async function loadHook(listPath: string, teamId: string, signal?: AbortSignal) {
  const { hooks } = await api<GoogleChatListResponse>(listPath, { signal });
  return hooks.find((hook) => hook.teamId === teamId) ?? null;
}

function GoogleChatForm({ wsKey, teamId }: { wsKey: string; teamId: string }) {
  const query = `?ws=${encodeURIComponent(wsKey)}`;
  const listPath = `/api/google-chat${query}`;
  const teamPath = `/api/google-chat/${encodeURIComponent(teamId)}`;
  const [hook, setHook] = useState<GoogleChatHook | null>();
  const [loadError, setLoadError] = useState("");
  const [url, setUrl] = useState("");
  const [changingUrl, setChangingUrl] = useState(false);
  const [draftEvents, setDraftEvents] = useState<GoogleChatEventKind[] | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    void loadHook(listPath, teamId, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setHook(next);
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setLoadError(error instanceof ApiError ? error.message : "Google Chat 連携を読み込めませんでした");
        }
      });
    return () => controller.abort();
  }, [listPath, teamId]);

  const events = draftEvents ?? hook?.events ?? DEFAULT_EVENTS;
  const showUrl = !hook || changingUrl;

  const runAction = async (action: () => Promise<void>, fallback: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toast(error instanceof ApiError ? error.message : fallback, { kind: "error" });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const resetForm = () => {
    setUrl("");
    setChangingUrl(false);
    setDraftEvents(null);
  };

  const refreshHook = async () => {
    try {
      const next = await loadHook(listPath, teamId);
      setHook(next);
      if (!next) resetForm();
    } catch {
      // 読み直せなければ、最後に取得できた設定を表示する。
    }
  };

  const save = () => runAction(async () => {
    const body: GoogleChatSaveRequest = showUrl ? { url: url.trim(), events } : { events };
    try {
      const result = await api<{ hook: GoogleChatHook }>(teamPath + query, { method: "PUT", body });
      setHook(result.hook);
      resetForm();
      toast(hook ? "保存しました" : "登録しました");
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
      toast(error.message, { kind: "error" });
      await refreshHook();
    }
  }, "保存に失敗しました");

  const sendTest = () => runAction(async () => {
    try {
      const result = await api<{ hook: GoogleChatHook }>(`${teamPath}/test${query}`, { method: "POST" });
      setHook(result.hook);
      toast("テスト送信しました。Google Chat を確かめてください");
    } catch (error) {
      toast(error instanceof ApiError ? error.message : "テスト送信に失敗しました", { kind: "error" });
      await refreshHook();
    }
  }, "テスト送信に失敗しました");

  const remove = () => runAction(async () => {
    const confirmed = await confirmDialog({
      title: "Google Chat 連携を削除しますか？",
      message: "このチームの課題の動きを、このスペースに知らせなくなります。Google Chat 側の Webhook は残ります。",
      confirmLabel: "削除",
      danger: true,
    });
    if (!confirmed) return;
    await api(teamPath + query, { method: "DELETE" });
    setHook(null);
    resetForm();
    toast("削除しました");
  }, "削除に失敗しました");

  if (hook === undefined && !loadError) return null;

  return (
    <Section
      title="Google Chat 連携"
      testId="google-chat-section"
      description="課題の動きを Google Chat のスペースに知らせます。スペースの「受信 Webhook」の URL を登録してください。URL は管理者にだけ、末尾だけを表示します。"
    >
      {loadError ? (
        <p className="text-danger" role="alert">{loadError}</p>
      ) : (
        <form noValidate onSubmit={(e) => { e.preventDefault(); void save(); }}>
          {hook && (
            <Field label="登録済みの URL">
              <div data-testid="google-chat-url-tail">{hook.urlTail}</div>
              {hook.lastSentAt !== null && <div className="muted small">最後に送った日時：{formatDateTime(hook.lastSentAt)}</div>}
              {(hook.disabled || hook.lastError) && (
                <div className="text-danger" data-testid="google-chat-error" role="status">
                  {hook.lastError && <div>{hook.lastError}</div>}
                  {hook.disabled && <div>送信を止めています。新しい URL を登録するか、テスト送信が成功すると再開します。</div>}
                </div>
              )}
            </Field>
          )}
          {showUrl && (
            <Field label="Webhook URL">
              <input
                className="input"
                type="url"
                aria-label="Webhook URL"
                placeholder="https://chat.googleapis.com/v1/spaces/…"
                data-testid="google-chat-url"
                autoComplete="off"
                value={url}
                disabled={busy}
                onChange={(e) => setUrl(e.target.value)}
              />
            </Field>
          )}
          <Field label="知らせる出来事">
            <div className="google-chat-events" role="group" aria-label="知らせる出来事">
              {GOOGLE_CHAT_EVENTS.map(({ kind, label }) => (
                <label key={kind}>
                  <input
                    type="checkbox"
                    data-testid={`google-chat-event-${kind}`}
                    checked={events.includes(kind)}
                    disabled={busy}
                    onChange={(e) => setDraftEvents(e.target.checked ? [...events, kind] : events.filter((event) => event !== kind))}
                  />
                  {label}
                </label>
              ))}
            </div>
          </Field>
          <div className="google-chat-actions">
            <Button type="submit" data-testid="google-chat-save" disabled={busy || (showUrl && !url.trim())}>
              {hook ? "保存" : "登録"}
            </Button>
            {hook && (
              <>
                <Button type="button" variant="ghost" disabled={busy} onClick={() => { setChangingUrl(!changingUrl); setUrl(""); }}>
                  {changingUrl ? "キャンセル" : "URL を変更"}
                </Button>
                <Button type="button" variant="ghost" data-testid="google-chat-test" disabled={busy} onClick={() => void sendTest()}>
                  テスト送信
                </Button>
                <Button type="button" variant="ghost" data-testid="google-chat-delete" disabled={busy} onClick={() => void remove()}>
                  削除
                </Button>
              </>
            )}
          </div>
        </form>
      )}
    </Section>
  );
}
