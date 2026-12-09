import { AUDIT_ACTION_LABELS, type AuditAction, type AuditPersonStatus } from "./audit";

export interface AuditFilter {
  workspace?: string;
  accountOnly?: boolean;
  actor?: string;
  action?: AuditAction;
  since?: number;
  until?: number;
  limit?: number;
  before?: string;
}

export interface AuditRow {
  id: string;
  workspace_id: string | null;
  actor_id: string | null;
  via: string | null;
  action: AuditAction;
  target_type: string | null;
  target_id: string | null;
  data: string;
  ip_address: string | null;
  created_at: number;
  workspace_name: string | null;
  workspace_url_key: string | null;
  actor_name: string | null;
  actor_email: string | null;
  actor_status: AuditPersonStatus | null;
  target_name: string | null;
  target_email: string | null;
  target_status: AuditPersonStatus | null;
}

export const DEFAULT_AUDIT_LIMIT = 100;
const WORKSPACE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export function buildAuditQuery(filter: AuditFilter): { sql: string } {
  const { workspace, accountOnly, actor, action, since, until, limit = DEFAULT_AUDIT_LIMIT, before } = filter;
  if (accountOnly !== undefined && typeof accountOnly !== "boolean") throw new Error("アカウント単位の指定が不正です");
  if (workspace !== undefined && accountOnly) throw new Error("ワークスペースとアカウント単位は同時に指定できません");
  const conditions: string[] = [];
  if (workspace !== undefined) {
    if (typeof workspace !== "string" || !WORKSPACE.test(workspace)) throw new Error("ワークスペースの URL キーが不正です");
    conditions.push(`COALESCE(w.url_key, json_extract(wd.data, '$.urlKey')) = '${workspace}'`);
  }
  if (accountOnly) conditions.push("a.workspace_id IS NULL");
  if (actor !== undefined) {
    if (typeof actor !== "string") throw new Error("実行者は UUID またはメールアドレスで指定してください");
    if (UUID.test(actor)) {
      conditions.push(`a.actor_id = '${actor.toLowerCase()}'`);
    } else if (EMAIL.test(actor)) {
      const email = actor.toLowerCase();
      conditions.push(`a.actor_id IN (
        SELECT id FROM users WHERE lower(email) = '${email}'
        UNION SELECT id FROM deleted_users WHERE lower(email) = '${email}'
      )`);
    } else {
      throw new Error("実行者は UUID またはメールアドレスで指定してください");
    }
  }
  if (action !== undefined) {
    if (typeof action !== "string" || !Object.hasOwn(AUDIT_ACTION_LABELS, action)) throw new Error("監査ログの操作が不正です");
    conditions.push(`a.action = '${action}'`);
  }
  if (since !== undefined) {
    if (!Number.isSafeInteger(since)) throw new Error("開始日時はミリ秒単位の整数で指定してください");
    conditions.push(`a.created_at >= ${since}`);
  }
  if (until !== undefined) {
    if (!Number.isSafeInteger(until)) throw new Error("終了日時はミリ秒単位の整数で指定してください");
    conditions.push(`a.created_at < ${until}`);
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("件数は 1〜500 の整数で指定してください");
  if (before !== undefined) {
    const cursor = typeof before === "string" && /^(-?\d+)\.([^.]*)$/.exec(before);
    if (!cursor || !Number.isSafeInteger(Number(cursor[1])) || !UUID.test(cursor[2])) {
      throw new Error("カーソルは <ミリ秒>.<UUID> の形式で指定してください");
    }
    conditions.push(`(a.created_at, a.id) < (${Number(cursor[1])}, '${cursor[2].toLowerCase()}')`);
  }

  const sql = `SELECT a.*,
    COALESCE(w.name, json_extract(wd.data, '$.name')) AS workspace_name,
    COALESCE(w.url_key, json_extract(wd.data, '$.urlKey')) AS workspace_url_key,
    COALESCE(au.name, ad.name) AS actor_name, COALESCE(au.email, ad.email) AS actor_email,
    CASE
      WHEN a.actor_id IS NULL THEN NULL
      WHEN am.user_id IS NOT NULL OR (a.workspace_id IS NULL AND au.id IS NOT NULL) THEN 'member'
      WHEN au.id IS NOT NULL THEN 'left'
      WHEN ad.id IS NOT NULL THEN 'deleted'
      ELSE 'purged'
    END AS actor_status,
    COALESCE(tu.name, td.name) AS target_name, COALESCE(tu.email, td.email) AS target_email,
    CASE
      WHEN a.target_type IS NOT 'user' OR a.target_id IS NULL THEN NULL
      WHEN tm.user_id IS NOT NULL OR (a.workspace_id IS NULL AND tu.id IS NOT NULL) THEN 'member'
      WHEN tu.id IS NOT NULL THEN 'left'
      WHEN td.id IS NOT NULL THEN 'deleted'
      ELSE 'purged'
    END AS target_status
  FROM audit_logs a
  LEFT JOIN workspaces w ON w.id = a.workspace_id
  -- 削除したワークスペースは、workspace.delete の記録に残した名前と URL キーで探せるようにする
  LEFT JOIN audit_logs wd ON w.id IS NULL AND wd.workspace_id = a.workspace_id AND wd.action = 'workspace.delete'
  LEFT JOIN users au ON au.id = a.actor_id
  LEFT JOIN members am ON am.user_id = au.id AND am.workspace_id = a.workspace_id
  LEFT JOIN deleted_users ad ON ad.id = a.actor_id
  LEFT JOIN users tu ON a.target_type = 'user' AND tu.id = a.target_id
  LEFT JOIN members tm ON tm.user_id = tu.id AND tm.workspace_id = a.workspace_id
  LEFT JOIN deleted_users td ON a.target_type = 'user' AND td.id = a.target_id
  ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
  ORDER BY a.created_at DESC, a.id DESC
  LIMIT ${limit + 1}`;
  if (!sql.startsWith("SELECT ") || sql.includes(";")) throw new Error("監査ログの読み取り SQL が不正です");
  return { sql };
}

export function auditPage(rows: AuditRow[], limit = DEFAULT_AUDIT_LIMIT) {
  const entries = rows.slice(0, limit);
  const last = entries.at(-1);
  return { entries, nextCursor: rows.length > limit && last ? `${last.created_at}.${last.id}` : null };
}
