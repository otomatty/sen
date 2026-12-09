import { useEffect, useState, type ReactNode } from "react";
import { AUDIT_ACTION_LABELS, type AuditLogEntry, type AuditLogListResponse, type AuditPerson } from "../../../shared/audit";
import { useIsAdmin } from "../../app/hooks";
import { Button, ViaBadge } from "../../components/ui";
import { api } from "../../lib/api";
import { localYmd } from "../../lib/utils";
import { useData } from "../../store/data";
import { useMembers } from "../../store/selectors";
import { Section } from "./parts";

const auditTime = new Intl.DateTimeFormat("ja-JP", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
// アカウント削除の実装でこの除外を外す。
const HIDDEN_FILTER_ACTION = "account.delete";

function AuditPersonDetails({ person, via }: { person: AuditPerson | null; via?: string | null }) {
  const status = person?.status === "left" ? "退出" : person?.status === "deleted" ? "削除済み" : null;
  const name = person?.status === "purged" ? "保存期間を過ぎたユーザー" : person ? person.name ?? person.email : "システム";
  const email = person?.status === "purged" ? null : person?.email;
  return (
    <span className="member-info">
      <span className="member-name-line">
        <b>{name}</b>
        {status && <span className="pill">{status}</span>}
        {via && <ViaBadge via={via} />}
      </span>
      {email && email !== name && <span className="muted small">{email}</span>}
    </span>
  );
}

function roleLabel(role: unknown): string {
  if (role === "admin") return "管理者";
  return role === "member" ? "メンバー" : "";
}

function domainList(value: unknown): string {
  if (!Array.isArray(value) || !value.every((domain) => typeof domain === "string")) return "";
  return value.length > 0 ? value.join("、") : "制限なし";
}

function describeAudit({ action, data, targetUser }: AuditLogEntry): ReactNode {
  const text = (key: string) => typeof data[key] === "string" ? data[key] : "";
  const change = (from: string, to: string) => from && to ? `${from} → ${to}` : "";
  switch (action) {
    case "workspace.rename":
      return change(text("from"), text("to"));
    case "workspace.allowed_domains":
      return change(domainList(data.from), domainList(data.to));
    case "member.role_change":
      return (
        <>
          {targetUser && <AuditPersonDetails person={targetUser} />}
          {change(roleLabel(data.from), roleLabel(data.to))}
        </>
      );
    case "member.join":
    case "member.remove":
      return targetUser && <AuditPersonDetails person={targetUser} />;
    case "invitation.create":
      return [text("email"), roleLabel(data.role)].filter(Boolean).join(" ・ ");
    case "invitation.resend":
    case "invitation.revoke":
      return text("email");
    case "api_token.create":
    case "api_token.delete":
      return text("name");
    case "ai_connection.create":
    case "ai_connection.delete":
      return text("clientName");
    case "github.repo_link":
    case "github.repo_unlink":
      return text("repo");
    case "github.repo_update": {
      const count = ["prDraftStateId", "prOpenStateId", "prMergedStateId"].filter((key) => Object.hasOwn(data, key)).length;
      return [text("repo"), count > 0 && `${count} 項目を変更`].filter(Boolean).join(" ・ ");
    }
    default:
      return null;
  }
}

function AuditLogRow({ entry }: { entry: AuditLogEntry }) {
  const date = new Date(entry.createdAt);
  return (
    <li className="audit-log-row" title={entry.ipAddress ? `IP: ${entry.ipAddress}` : undefined}>
      <time className="muted small" dateTime={date.toISOString()}>
        {localYmd(date).replaceAll("-", "/")} {auditTime.format(date)}
      </time>
      <AuditPersonDetails person={entry.actor} via={entry.via} />
      <div>
        <b>{AUDIT_ACTION_LABELS[entry.action]}</b>
        <div className="muted small">{describeAudit(entry)}</div>
      </div>
    </li>
  );
}

function AuditLogList({ query }: { query: string }) {
  const [request, setRequest] = useState<{ before?: string }>({});
  const [entries, setEntries] = useState<AuditLogEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams(query);
    if (request.before) params.set("before", request.before);
    api<AuditLogListResponse>(`/api/audit-logs?${params}`, { signal: controller.signal })
      .then((page) => {
        if (controller.signal.aborted) return;
        setEntries((current) => request.before ? [...current, ...page.entries] : page.entries);
        setNextCursor(page.nextCursor);
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [query, request]);

  return (
    <>
      {entries.length > 0 && (
        <ul className="audit-log-list">
          {entries.map((entry) => <AuditLogRow key={entry.id} entry={entry} />)}
        </ul>
      )}
      {loading && <p className="muted settings-empty" role="status">読み込み中…</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {!loading && !error && entries.length === 0 && <p className="muted settings-empty">記録はまだありません</p>}
      {nextCursor && (
        <div className="audit-log-more">
          <Button type="button" disabled={loading} onClick={() => {
            setLoading(true);
            setError(null);
            setRequest({ before: nextCursor });
          }}>
            さらに読み込む
          </Button>
        </div>
      )}
    </>
  );
}

function AuditLogContent({ wsKey }: { wsKey: string }) {
  const members = useMembers();
  const [action, setAction] = useState("");
  const [actor, setActor] = useState("");
  const params = new URLSearchParams({ ws: wsKey, limit: "50" });
  if (action) params.set("action", action);
  if (actor) params.set("actor", actor);
  const query = params.toString();

  return (
    <>
      <div className="audit-log-filters">
        <label>
          操作
          <select value={action} onChange={(e) => setAction(e.target.value)}>
            <option value="">すべて</option>
            {Object.entries(AUDIT_ACTION_LABELS)
              .filter(([value]) => value !== HIDDEN_FILTER_ACTION)
              .map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label>
          実行した人
          <select value={actor} onChange={(e) => setActor(e.target.value)}>
            <option value="">すべて</option>
            {members.map((member) => <option key={member.id} value={member.id}>{member.name}（{member.email}）</option>)}
          </select>
        </label>
      </div>
      <AuditLogList key={query} query={query} />
    </>
  );
}

export function AuditLogSettings() {
  const admin = useIsAdmin();
  const wsKey = useData((s) => s.workspace?.urlKey ?? "");
  return (
    <Section title="監査ログ" description="ワークスペースの設定やメンバーに関する操作の記録です。1 年間保存します。">
      {admin
        ? wsKey && <AuditLogContent key={wsKey} wsKey={wsKey} />
        : <p className="muted settings-empty">監査ログは管理者だけが見られます</p>}
    </Section>
  );
}
