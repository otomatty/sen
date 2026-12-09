import { useEffect, useState } from "react";
import {
  AlertTriangle, Ban, Bell, CircleCheck, ExternalLink, FileText, History, KeyRound, LogOut,
  MessageSquare, Paperclip, RotateCcw, Sparkles, Trash2, User, Users,
} from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router";
import type { AccountDeletionPreview } from "../../../shared/types";
import { canChangeAccount, deleteCurrentAccount, signInWithGoogle } from "../../app/session";
import { GoogleIcon } from "../../components/icons";
import { Button, Modal, Spinner } from "../../components/ui";
import { api, ApiError } from "../../lib/api";
import { useData } from "../../store/data";

const DELETED_ITEMS = [
  { icon: User, label: "プロフィール", detail: "名前・メールアドレス・GitHub のユーザー名" },
  { icon: KeyRound, label: "ログイン情報" },
  { icon: Sparkles, label: "AI 連携", detail: "トークンと接続" },
  { icon: Bell, label: "通知", detail: "あなたあての通知" },
  { icon: Users, label: "ワークスペースへの参加" },
];

const RETAINED_ITEMS = [
  { icon: FileText, label: "課題" },
  { icon: MessageSquare, label: "コメント" },
  { icon: History, label: "変更履歴" },
  { icon: Paperclip, label: "添付ファイル" },
];

const WORKSPACE_OUTCOMES = {
  leave: { icon: LogOut, label: "外れる", className: "pill" },
  blocked: { icon: Ban, label: "対応が必要", className: "pill warn" },
  delete_workspace: { icon: Trash2, label: "一緒に削除", className: "pill danger" },
};

export function useDeleteAccountQuery(enabled = true) {
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const params = new URLSearchParams(search);
    if (params.get("delete") !== "1") return;
    setOpen(true);
    params.delete("delete");
    navigate({ pathname, search: params.toString(), hash }, { replace: true });
  }, [enabled, pathname, search, hash, navigate]);
  return [open, setOpen] as const;
}

export function DeleteAccountDialog({ onClose }: { onClose: () => void }) {
  const { pathname, search, hash } = useLocation();
  const [preview, setPreview] = useState<AccountDeletionPreview | null>(null);
  const [confirmEmail, setConfirmEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const blocked = useData(canChangeAccount);
  const blockedCount = preview?.workspaces.filter(({ outcome }) => outcome === "blocked").length ?? 0;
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
    const workspaces = preview.workspaces.flatMap(({ id, outcome }) =>
      outcome === "blocked" ? [] : [{ id, outcome }],
    );
    setBusy(true);
    setError(null);
    try {
      if (await deleteCurrentAccount(confirmEmail, workspaces)) return;
    } catch (err) {
      const message = (err as Error).message;
      if (err instanceof ApiError && err.status === 403 && err.code === "reauth_required") {
        setPreview((current) => current && { ...current, sessionFresh: false });
      } else {
        setError(message);
        if (err instanceof ApiError && err.status === 409) {
          try {
            setPreview(await api<AccountDeletionPreview>("/api/me/deletion"));
          } catch (refreshError) {
            setPreview((current) => current && { ...current, canDelete: false });
            setError(`${message}\n確認内容を読み直せませんでした。${(refreshError as Error).message}`);
          }
        }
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
    <Modal onClose={close} className="delete-account-dialog" align="center" testId="delete-account-dialog">
      <header className="delete-account-header">
        <span className="delete-account-header-icon"><AlertTriangle size={21} aria-hidden /></span>
        <div>
          <h2>アカウントを削除</h2>
          <p>元に戻せません</p>
        </div>
      </header>
      <div className="delete-account-body" inert={busy}>
        {!preview && !error && <div className="delete-account-loading" role="status"><Spinner size={14} /> 読み込んでいます…</div>}
        {preview && (
          <>
            <div className="delete-account-cards">
              <section className="delete-account-card delete-account-card-deleted">
                <h3><Trash2 size={17} aria-hidden /> 消えるもの</h3>
                <ul>
                  {DELETED_ITEMS.map(({ icon: Icon, label, detail }) => (
                    <li key={label}>
                      <Icon size={15} aria-hidden />
                      <div>{label}{detail && <small>{detail}</small>}</div>
                    </li>
                  ))}
                </ul>
              </section>
              <section className="delete-account-card delete-account-card-retained">
                <h3><CircleCheck size={17} aria-hidden /> 残るもの</h3>
                <ul>
                  {RETAINED_ITEMS.map(({ icon: Icon, label }) => (
                    <li key={label}><Icon size={15} aria-hidden /> {label}</li>
                  ))}
                </ul>
                <p className="delete-account-card-note">あなたが作成したものは「（退出したメンバー）」と表示されます。</p>
              </section>
            </div>
            <section className="delete-account-workspaces">
              <h3>ワークスペース</h3>
              {blockedCount > 0 && (
                <div className="delete-account-banner delete-account-banner-warn" role="status">
                  <Ban size={17} aria-hidden />
                  <span>削除する前に、{blockedCount} 件の対応が必要です</span>
                </div>
              )}
              {preview.workspaces.length === 0 ? (
                <p className="delete-account-muted">参加しているワークスペースはありません。</p>
              ) : (
                <ul className="delete-account-workspace-list">
                  {preview.workspaces.map(({ id, name, urlKey, outcome, reason }) => {
                    const { icon: Icon, label, className } = WORKSPACE_OUTCOMES[outcome];
                    return (
                      <li className="delete-account-workspace-row" key={id}>
                        <span className="ws-avatar" aria-hidden>{Array.from(name)[0]}</span>
                        <strong>{name}</strong>
                        <span className={className}><Icon size={12} aria-hidden /> {label}</span>
                        {outcome === "delete_workspace" && (
                          <p className="delete-account-workspace-detail">あなたしかいないため、ワークスペースごと削除されます</p>
                        )}
                        {outcome === "blocked" && (
                          <div className="delete-account-workspace-detail">
                            <p>{reason}</p>
                            <Link className="btn btn-secondary btn-sm" to={`/${urlKey}/settings/members`} onClick={onClose}>
                              メンバーの設定を開く <ExternalLink size={13} aria-hidden />
                            </Link>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
            <div className="delete-account-banner">
              <RotateCcw size={17} aria-hidden />
              <p>同じ Google アカウントで再登録すると、新しいアカウントになります。招待は受け直し、これまでの課題やコメントは引き継がれません。</p>
            </div>
          </>
        )}
        {error && (
          <div className="delete-account-banner delete-account-banner-error" role="alert">
            <AlertTriangle size={17} aria-hidden />
            <span>{error}</span>
          </div>
        )}
        {blocked && (
          <div className="delete-account-banner delete-account-banner-warn" role="status">
            <AlertTriangle size={17} aria-hidden />
            <span>{blocked}</span>
          </div>
        )}
        {preview?.sessionFresh && (
          <label className="delete-account-confirmation">
            メールアドレスを入力して確認
            <input
              className="input"
              type="email"
              autoCapitalize="off"
              autoComplete="off"
              spellCheck={false}
              placeholder={preview.email}
              value={confirmEmail}
              onChange={(e) => setConfirmEmail(e.target.value)}
            />
          </label>
        )}
        {preview && !preview.sessionFresh && (
          <div className="delete-account-banner delete-account-banner-reauth">
            <KeyRound size={17} aria-hidden />
            <div>
              <p role="status">安全のため、もう一度ログインしてください</p>
              <Button size="sm" icon={<GoogleIcon />} disabled={busy || !!blocked} onClick={reauthenticate}>
                Google でログインし直す
              </Button>
            </div>
          </div>
        )}
      </div>
      <footer className="delete-account-footer">
        <Button variant="ghost" onClick={onClose} disabled={busy} autoFocus>キャンセル</Button>
        <Button variant="danger" icon={<Trash2 size={16} aria-hidden />} onClick={removeAccount} disabled={!canDelete}>
          アカウントを削除する
        </Button>
      </footer>
    </Modal>
  );
}
