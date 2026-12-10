import { useEffect, useRef, useState } from "react";
import type { GitHubConnection, GitHubConnectionRequest, GitHubRepo, GitHubStatus, WorkflowState } from "../../../shared/types";
import { useIsAdmin } from "../../app/hooks";
import { ApiError, api } from "../../lib/api";
import { Button } from "../../components/ui";
import { confirmDialog } from "../../components/ConfirmDialog";
import { useData } from "../../store/data";
import { engine } from "../../store/engine";
import { useTeams } from "../../store/selectors";
import { daysUntil, connectionKind, useCurrentGitHubConnection, useGitHubConnection } from "../../store/githubConnection";
import { toast } from "../../store/ui";
import { copyText } from "../../lib/utils";
import { Field, Section } from "./parts";

/** 設定 → ワークスペースの「GitHub 連携」。対象のワークスペースだけで出す */
/** 応答を待つあいだにワークスペースを切り替えた（またはアンマウントした）あとかどうか。古い応答で新しい状態を上書きしないために使う */
function useStillInWorkspace(wsKey: string): () => boolean {
  const latest = useRef(wsKey);
  latest.current = wsKey;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return () => mounted.current && latest.current === wsKey;
}

export function GitHubSection() {
  const isDemo = typeof __SEN_DEMO__ !== "undefined" && __SEN_DEMO__;
  const wsKey = useData((s) => s.workspace?.urlKey ?? "");
  const admin = useIsAdmin();
  const teams = useTeams();
  const repos = useData((s) => s.githubRepos);
  const states = useData((s) => s.states);
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const connection = useCurrentGitHubConnection(wsKey);
  const loadConnection = useGitHubConnection((s) => s.load);

  // 管理者だけが接続の状態を取る
  useEffect(() => {
    if (isDemo || !wsKey || !admin) return;
    void loadConnection(wsKey);
  }, [isDemo, wsKey, admin, loadConnection]);

  useEffect(() => {
    if (isDemo || !wsKey) return;
    let gone = false;
    setStatus(null);
    void api<GitHubStatus>(`/api/github/status?ws=${encodeURIComponent(wsKey)}`)
      .then((next) => {
        if (!gone) setStatus(next);
      })
      .catch(() => {
        if (!gone) setStatus({ enabled: false, login: null, error: null, webhookUrl: "" });
      });
    return () => {
      gone = true;
    };
  }, [isDemo, wsKey]);

  if (isDemo || !wsKey || !status) return null;
  if (!admin && !status.enabled) return null;

  const refresh = async () => {
    if (admin) await loadConnection(wsKey);
    await engine.pull();
    try {
      const next = await api<GitHubStatus>(`/api/github/status?ws=${encodeURIComponent(wsKey)}`);
      setStatus(next);
    } catch {
      // 状態の取り直しに失敗しても、連携そのものは残す
    }
  };

  // 新しく連携したり PR の自動移動を保存したりできるのは、使える接続があるあいだだけ。
  // 管理者は接続の状態（読み込み前は status）で見る。接続を外したあとも、連携済みのリポジトリと「連携を外す」は出す
  const usable = admin && connection ? ["env", "active", "expiring"].includes(connectionKind(connection)) : status.enabled;
  const needsConnection = admin && !usable && teams.some((team) => !repos[team.id]);

  return (
    <Section
      title="GitHub 連携"
      testId="github-section"
      description="チーム 1 つと GitHub のリポジトリ 1 つを対応させます。トークンの値はここには出ません。"
    >
      {admin && <ConnectionField wsKey={wsKey} connection={connection} onChanged={refresh} />}
      {status.enabled && !(admin && connection?.source === "table") && (
        <Field label="トークン">
          <div>
            <div data-testid="github-login">{status.login ? `トークンのユーザー：${status.login}` : "トークンのユーザーを取得できませんでした"}</div>
            {status.error && (
              <div className="text-danger" data-testid="github-error">
                {status.error}
              </div>
            )}
          </div>
        </Field>
      )}
      {needsConnection && (
        <p className="muted" data-testid="github-connect-first">
          接続してから連携できます
        </p>
      )}
      {teams.map((team) => {
        const repo = repos[team.id];
        if (!repo && !usable) return null;
        if (!admin && !status.enabled) return null;
        const teamStates = Object.values(states)
          .filter((state) => state.teamId === team.id)
          .sort((a, b) => a.position - b.position);
        return (
          <div key={team.id} className="github-block" data-testid={`github-team-${team.key}`}>
            <div className="field-label">
              <span>{team.name}</span>
              <span className="muted small">{team.key}</span>
            </div>
            {repo ? (
              <LinkedRepo
                repo={repo}
                teamKey={team.key}
                states={teamStates}
                admin={admin}
                connected={usable}
                webhookUrl={connection?.webhookUrl || status.webhookUrl}
                webhookSecret={connection?.source === "table" ? (connection.webhookSecret ?? null) : null}
                onChanged={refresh}
              />
            ) : admin ? (
              <LinkForm wsKey={wsKey} teamId={team.id} teamKey={team.key} onLinked={refresh} />
            ) : (
              <p className="muted">まだ連携していません</p>
            )}
          </div>
        );
      })}
    </Section>
  );
}

function LinkForm({ wsKey, teamId, teamKey, onLinked }: { wsKey: string; teamId: string; teamKey: string; onLinked: () => Promise<void> }) {
  const [repo, setRepo] = useState("");
  const [busy, setBusy] = useState(false);
  const stillHere = useStillInWorkspace(wsKey);
  const submit = async () => {
    const name = repo.trim();
    if (!name || busy) return;
    setBusy(true);
    try {
      await api(`/api/github/repos?ws=${encodeURIComponent(wsKey)}`, { method: "POST", body: { teamId, repo: name } });
      if (!stillHere()) return;
      setRepo("");
      await onLinked();
      toast("リポジトリを連携しました");
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "連携に失敗しました", { kind: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="github-row">
      <input
        className="input"
        value={repo}
        placeholder="owner/name"
        aria-label={`${teamKey} のリポジトリ`}
        data-testid={`github-repo-${teamKey}`}
        onChange={(e) => setRepo(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void submit();
        }}
      />
      <Button type="button" data-testid={`github-link-${teamKey}`} disabled={busy || !repo.trim()} onClick={() => void submit()}>
        {busy ? "連携しています…" : "連携する"}
      </Button>
    </div>
  );
}

function LinkedRepo({
  repo,
  teamKey,
  states,
  admin,
  connected,
  webhookUrl,
  webhookSecret,
  onChanged,
}: {
  repo: GitHubRepo;
  teamKey: string;
  states: WorkflowState[];
  admin: boolean;
  /** 使える接続があるか。無いあいだは、Webhook の案内と PR の自動移動の保存を出さない（連携を外すだけできる） */
  connected: boolean;
  webhookUrl: string;
  /** 表に登録した接続の secret。環境変数で動いているときは null */
  webhookSecret: string | null;
  onChanged: () => Promise<void>;
}) {
  const wsKey = useData((s) => s.workspace?.urlKey ?? "");
  const stillHere = useStillInWorkspace(wsKey);
  const [draft, setDraft] = useState(repo.prDraftStateId ?? "");
  const [open, setOpen] = useState(repo.prOpenStateId ?? "");
  const [merged, setMerged] = useState(repo.prMergedStateId ?? "");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setDraft(repo.prDraftStateId ?? "");
    setOpen(repo.prOpenStateId ?? "");
    setMerged(repo.prMergedStateId ?? "");
  }, [repo.prDraftStateId, repo.prOpenStateId, repo.prMergedStateId]);

  const save = async () => {
    if (!wsKey || busy) return;
    setBusy(true);
    try {
      await api(`/api/github/repos/${repo.teamId}?ws=${encodeURIComponent(wsKey)}`, {
        method: "PATCH",
        body: {
          prDraftStateId: draft || null,
          prOpenStateId: open || null,
          prMergedStateId: merged || null,
        },
      });
      if (!stillHere()) return;
      await onChanged();
      toast("保存しました");
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "保存に失敗しました", { kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  const unlink = async () => {
    if (!wsKey || busy) return;
    const ok = await confirmDialog({
      title: "GitHub との連携を外しますか？",
      message: "このリポジトリの課題とプルリクエストの紐づけを消します。GitHub の Issue と Sen の課題そのものは残り、自動で作った Webhook も消します。",
      confirmLabel: "連携を外す",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api(`/api/github/repos/${repo.teamId}?ws=${encodeURIComponent(wsKey)}`, { method: "DELETE" });
      if (!stillHere()) return;
      await onChanged();
      toast("連携を外しました");
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "連携を外せませんでした", { kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="github-row">
        <a href={`https://github.com/${repo.repo}`} target="_blank" rel="noopener noreferrer" data-testid={`github-repo-name-${teamKey}`}>
          {repo.repo}
        </a>
        {admin && (
          <Button type="button" variant="ghost" data-testid={`github-unlink-${teamKey}`} disabled={busy} onClick={() => void unlink()}>
            連携を外す
          </Button>
        )}
      </div>
      {connected && (
        <div className="github-hook" data-testid={`github-webhook-${teamKey}`}>
          {repo.hook === "auto" ? (
            <span>自動で作成済み</span>
          ) : (
            <div data-testid={`github-webhook-manual-${teamKey}`}>
              <p>Webhook を自動で作れませんでした。sen-bot にこのリポジトリの Admin 権限があるか確かめてください。</p>
              <p>手で設定してください。</p>
              <p>
                URL: <code className="github-url" data-testid={`github-webhook-url-${teamKey}`}>{webhookUrl}</code>
              </p>
              <p>選ぶイベント: Issues、Issue comments、Pull requests。Content type は application/json です。</p>
              {webhookSecret ? (
                <div className="github-secret">
                  <span>secret:</span>
                  <code className="github-url" data-testid={`github-webhook-secret-${teamKey}`}>{webhookSecret}</code>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid={`github-webhook-secret-copy-${teamKey}`}
                    onClick={() => void copyText(webhookSecret).then(() => toast("secret をコピーしました"))}
                  >
                    コピー
                  </Button>
                </div>
              ) : (
                <p>secret には、環境変数 GITHUB_WEBHOOK_SECRET の値を入れてください。</p>
              )}
            </div>
          )}
        </div>
      )}
      <div className="github-pr">
        <PrSelect label="下書きの PR" testId={`github-pr-draft-${teamKey}`} value={draft} states={states} disabled={!admin || !connected} onChange={setDraft} />
        <PrSelect label="レビュー待ちの PR" testId={`github-pr-open-${teamKey}`} value={open} states={states} disabled={!admin || !connected} onChange={setOpen} />
        <PrSelect label="マージした PR" testId={`github-pr-merged-${teamKey}`} value={merged} states={states} disabled={!admin || !connected} onChange={setMerged} />
      </div>
      {admin && connected && (
        <div className="github-row">
          <Button type="button" data-testid={`github-pr-save-${teamKey}`} disabled={busy} onClick={() => void save()}>
            {busy ? "保存しています…" : "自動の移動を保存"}
          </Button>
        </div>
      )}
    </div>
  );
}

function PrSelect({
  label,
  testId,
  value,
  states,
  disabled,
  onChange,
}: {
  label: string;
  testId: string;
  value: string;
  states: WorkflowState[];
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label className="github-pr-field">
      <span className="muted small">{label}</span>
      <select className="input" aria-label={label} data-testid={testId} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        <option value="">変えない</option>
        {states.map((state) => (
          <option key={state.id} value={state.id}>
            {state.name}
          </option>
        ))}
      </select>
    </label>
  );
}

/** サーバーが 401 のときに入れる定型の文。これだけなら、上の文と重なるので出さない */
const GENERIC_INVALID_MESSAGE = "GitHub のトークンが無効です";

const GUIDE_URL = "https://github.com/otomatty/sen/blob/main/docs/guide/14-github.md#sen-bot-のトークンで接続する";

function pad(n: number) {
  return String(n).padStart(2, "0");
}

function formatDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 期限の日付（その日の 0 時）をミリ秒にする。ローカルの時刻 */
function dateToMs(value: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
}

function ConnectionField({
  wsKey,
  connection,
  onChanged,
}: {
  wsKey: string;
  connection: GitHubConnection | null;
  onChanged: () => Promise<void>;
}) {
  const setConnection = useGitHubConnection((s) => s.set);
  const loadConnection = useGitHubConnection((s) => s.load);
  const loadFailed = useGitHubConnection((s) => s.wsKey === wsKey && s.failed);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState("");
  const [owner, setOwner] = useState("");
  const [date, setDate] = useState("");
  const [noExpiry, setNoExpiry] = useState(true);
  const stillHere = useStillInWorkspace(wsKey);

  if (!connection && loadFailed) {
    return (
      <Field label="接続">
        <div className="github-connection" data-testid="github-connection-load-failed">
          <span className="muted">接続の状態を読み込めませんでした。</span>{" "}
          <button type="button" className="btn" data-testid="github-connection-retry" onClick={() => void loadConnection(wsKey)}>
            もう一度読み込む
          </button>
        </div>
      </Field>
    );
  }

  if (!connection) {
    return (
      <Field label="接続">
        <div className="github-connection" data-testid="github-connection">
          <span className="muted">読み込んでいます…</span>
        </div>
      </Field>
    );
  }

  const kind = connectionKind(connection);
  const days = daysUntil(connection.expiresAt);
  const replacing = connection.source === "table";

  const open = () => {
    setToken("");
    setOwner(replacing ? (connection.owner ?? "") : "");
    setNoExpiry(!replacing || connection.expiresAt == null);
    setDate(replacing && connection.expiresAt != null ? formatDate(connection.expiresAt) : "");
    setEditing(true);
  };
  const close = () => {
    setToken("");
    setEditing(false);
  };

  const expiresAt = noExpiry ? null : dateToMs(date);
  const canSave = !busy && token.trim() !== "" && owner.trim() !== "" && (noExpiry || expiresAt !== null);

  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    const body: GitHubConnectionRequest = { token: token.trim(), owner: owner.trim(), expiresAt };
    try {
      const next = await api<GitHubConnection>(`/api/github/connection?ws=${encodeURIComponent(wsKey)}`, { method: "PUT", body });
      if (!stillHere()) return;
      setConnection(wsKey, next);
      close();
      toast(replacing ? "差し替えました。古いトークンは、GitHub の設定から取り消してください。" : "接続しました");
      await onChanged();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "接続できませんでした", { kind: "error" });
    } finally {
      setToken("");
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (busy) return;
    const ok = await confirmDialog({
      title: "GitHub との接続を外しますか？",
      message: "同期が止まります。リポジトリと課題の紐づけは残ります。GitHub 側のトークンは、GitHub の設定から取り消してください。",
      confirmLabel: "接続を外す",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api(`/api/github/connection?ws=${encodeURIComponent(wsKey)}`, { method: "DELETE" });
      if (!stillHere()) return;
      close();
      await onChanged();
      toast("接続を外しました");
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "接続を外せませんでした", { kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Field label="接続">
      <div className="github-connection" data-testid="github-connection" data-state={kind}>
        <div data-testid={`github-connection-${kind}`}>
          {kind === "none" && (
            <div>
              <div>GitHub に接続していません</div>
              <a href={GUIDE_URL} target="_blank" rel="noopener noreferrer" data-testid="github-connection-guide">
                準備の手順
              </a>
            </div>
          )}
          {kind === "env" && <div>環境変数のトークンで接続しています</div>}
          {(kind === "active" || kind === "expiring") && (
            <div>
              <div data-testid="github-connection-summary">
                {connection.login} · {connection.owner} · …{connection.tokenLast4} ·{" "}
                {connection.expiresAt != null ? `${formatDate(connection.expiresAt)} まで` : "期限なし"}
              </div>
              {kind === "expiring" && (
                <div className="text-warn" data-testid="github-connection-expiry-warning">
                  あと {days} 日で切れます
                </div>
              )}
            </div>
          )}
          {kind === "invalid" && (
            <div className="text-danger" data-testid="github-connection-error">
              <div>トークンが使えません。同期を止めています</div>
              {connection.status === "expired" ? (
                <div>期限が切れました</div>
              ) : (
                connection.lastError && connection.lastError !== GENERIC_INVALID_MESSAGE && <div>{connection.lastError}</div>
              )}
            </div>
          )}
        </div>
        {!editing && (
          <div className="github-row">
            {(kind === "none" || kind === "env") && (
              <Button type="button" data-testid="github-connection-register" disabled={busy} onClick={open}>
                トークンを登録
              </Button>
            )}
            {(kind === "active" || kind === "expiring" || kind === "invalid") && (
              <>
                <Button type="button" data-testid="github-connection-replace" disabled={busy} onClick={open}>
                  差し替え
                </Button>
                <Button type="button" variant="ghost" data-testid="github-connection-disconnect" disabled={busy} onClick={() => void disconnect()}>
                  接続を外す
                </Button>
              </>
            )}
          </div>
        )}
        {editing && (
          <form
            className="github-connection-form"
            data-testid="github-connection-form"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <label>
              <span className="muted small">トークン</span>
              <input
                className="input"
                type="password"
                autoComplete="off"
                value={token}
                placeholder="github_pat_…"
                data-testid="github-connection-token"
                onChange={(e) => setToken(e.target.value)}
              />
            </label>
            <label>
              <span className="muted small">Organization</span>
              <input
                className="input"
                value={owner}
                placeholder="acme-org"
                autoComplete="off"
                data-testid="github-connection-owner"
                onChange={(e) => setOwner(e.target.value)}
              />
            </label>
            <label>
              <span className="muted small">期限</span>
              <input
                className="input"
                type="date"
                value={date}
                disabled={noExpiry}
                data-testid="github-connection-expires"
                onChange={(e) => setDate(e.target.value)}
              />
            </label>
            <label className="github-check">
              <input type="checkbox" checked={noExpiry} data-testid="github-connection-no-expiry" onChange={(e) => setNoExpiry(e.target.checked)} />
              <span>期限なし</span>
            </label>
            {replacing && <p className="muted small">差し替えたあと、古いトークンは GitHub の設定から取り消してください。</p>}
            <div className="github-row">
              <Button type="submit" variant="primary" data-testid="github-connection-save" disabled={!canSave}>
                {busy ? "確かめています…" : "保存"}
              </Button>
              <Button type="button" variant="ghost" data-testid="github-connection-cancel" disabled={busy} onClick={close}>
                キャンセル
              </Button>
            </div>
          </form>
        )}
      </div>
    </Field>
  );
}
