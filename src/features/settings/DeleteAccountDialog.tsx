import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router";
import type { AccountDeletionPreview } from "../../../shared/types";
import { canChangeAccount, deleteCurrentAccount, signInWithGoogle } from "../../app/session";
import { GoogleIcon } from "../../components/icons";
import { Button, Modal, Spinner } from "../../components/ui";
import { api, ApiError } from "../../lib/api";
import { useData } from "../../store/data";

const REAUTH_MESSAGE = "安全のため、もう一度ログインしてから削除してください";

export function DeleteAccountDialog({ onClose }: { onClose: () => void }) {
  const { pathname, search, hash } = useLocation();
  const [preview, setPreview] = useState<AccountDeletionPreview | null>(null);
  const [confirmEmail, setConfirmEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const blocked = useData(canChangeAccount);
  const canDelete = preview?.canDelete && preview.sessionFresh &&
    confirmEmail.toLowerCase() === preview.email.toLowerCase() && !blocked && !busy;

  useEffect(() => {
    const controller = new AbortController();
    api<AccountDeletionPreview>("/api/me/deletion", { signal: controller.signal })
      .then(setPreview)
      .catch((err: Error) => {
        if (!controller.signal.aborted) setError(err.message);
      });
    return () => controller.abort();
  }, []);

  const removeAccount = async () => {
    if (!canDelete) return;
    setBusy(true);
    setError(null);
    try {
      if (await deleteCurrentAccount(confirmEmail)) return;
    } catch (err) {
      setError((err as Error).message);
      if (err instanceof ApiError && err.status === 403 && err.code === "reauth_required") {
        setPreview((current) => current && { ...current, sessionFresh: false });
      }
      if (err instanceof ApiError && err.status === 409) {
        setPreview((current) => current && { ...current, canDelete: false });
      }
    }
    setBusy(false);
  };

  const reauthenticate = async () => {
    setBusy(true);
    setError(null);
    const params = new URLSearchParams(search);
    params.set("delete", "1");
    try {
      await signInWithGoogle({ callbackURL: `${pathname}?${params}${hash}`, errorCallbackURL: "/login" });
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  const close = () => {
    if (!busy) onClose();
  };

  return (
    <Modal onClose={close} width={560} align="center" testId="delete-account-dialog">
      <div className="confirm-body" style={{ overflowWrap: "anywhere" }} inert={busy}>
        <h2>アカウントの削除</h2>
        {!preview && !error && <div role="status"><Spinner size={14} /> 読み込んでいます…</div>}
        {preview && (
          <>
            <strong>消えるもの</strong>
            <p>プロフィール（名前・メールアドレス・GitHub のユーザー名）、ログイン情報、AI 連携のトークンと接続、あなたあての通知、各ワークスペースのメンバーとしての参加</p>
            <strong>残るもの</strong>
            <p>あなたが作った課題・コメント・変更履歴・添付ファイル（「（退出したメンバー）」と表示されます）</p>
            <strong>ワークスペースごとの扱い</strong>
            {preview.workspaces.length === 0 && <p>参加しているワークスペースはありません。</p>}
            {preview.workspaces.map(({ id, name, urlKey, outcome, reason }) => (
              <div key={id}>
                <b>{name}</b>
                {outcome === "leave" && <p>このワークスペースから外れます</p>}
                {outcome === "delete_workspace" && (
                  <div className="form-error">あなたしかいないため、ワークスペースごと削除されます</div>
                )}
                {outcome === "blocked" && (
                  <>
                    <div className="form-error">{reason}</div>
                    <Link className="settings-inline-link" to={`/${urlKey}/settings/members`} onClick={onClose}>
                      メンバーの設定
                    </Link>
                  </>
                )}
              </div>
            ))}
            <p>監査のため、名前とメールアドレスを 1 年間保存し、その後に消去します。</p>
            <p>同じ Google アカウントでまた登録できますが、新しいアカウントになります。ワークスペースには招待を受け直す必要があり、これまでの課題やコメントは引き継がれません。</p>
            {!preview.sessionFresh && (
              <div>
                {error !== REAUTH_MESSAGE && <p>{REAUTH_MESSAGE}</p>}
                <Button icon={<GoogleIcon />} disabled={busy || !!blocked} onClick={reauthenticate}>
                  Google でログインし直す
                </Button>
              </div>
            )}
            <label style={{ display: "grid", gap: 6 }}>
              確認のため、メールアドレス（{preview.email}）を入力してください
              <input
                className="input"
                type="email"
                autoCapitalize="off"
                autoComplete="off"
                spellCheck={false}
                value={confirmEmail}
                onChange={(e) => setConfirmEmail(e.target.value)}
              />
            </label>
          </>
        )}
        {blocked && <div className="form-error" role="status">{blocked}</div>}
        {error && <div className="form-error" role="alert">{error}</div>}
      </div>
      <div className="create-foot">
        <span className="spacer" />
        <Button variant="ghost" onClick={onClose} disabled={busy} autoFocus>キャンセル</Button>
        <Button variant="danger" onClick={removeAccount} disabled={!canDelete}>アカウントを削除する</Button>
      </div>
    </Modal>
  );
}
