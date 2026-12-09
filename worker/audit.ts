import type { Context } from "hono";
import { AUDIT_ACTION_LABELS, type AuditAction, type AuditLogListResponse, type AuditPerson } from "../shared/audit";
import { all, stmt } from "./db";
import type { AppEnv } from "./env";

export const AUDIT_RETENTION_MS = 365 * 86_400_000;
export const DELETED_USER_RETENTION_MS = 365 * 86_400_000;

interface AuditEntryInput {
  workspaceId: string | null;
  actorId: string | null;
  via?: string | null;
  action: AuditAction;
  targetType?: string;
  targetId?: string;
  data?: Record<string, unknown>;
  ip?: string | null;
  now?: number;
}

/** onlyIfChanged を渡す場合は、同じ batch の変更文の直後に置く */
export function auditStatement(db: D1Database, entry: AuditEntryInput, onlyIfChanged = false): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO audit_logs (id, workspace_id, actor_id, via, action, target_type, target_id, data, ip_address, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${onlyIfChanged ? " WHERE changes() > 0" : ""}`,
    crypto.randomUUID(), entry.workspaceId, entry.actorId, entry.via ?? null, entry.action,
    entry.targetType ?? null, entry.targetId ?? null, JSON.stringify(entry.data ?? {}), entry.ip ?? null,
    entry.now ?? Date.now(),
  );
}

export async function recordAudit(db: D1Database, entry: AuditEntryInput): Promise<void> {
  await auditStatement(db, entry).run();
}

export function requestIp(c: Context<AppEnv>): string | null {
  return c.req.header("cf-connecting-ip") ?? null;
}

export async function resolvePeople(db: D1Database, workspaceId: string, ids: Iterable<string>): Promise<Map<string, AuditPerson>> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return new Map();
  // ID を JSON 配列で渡し、D1 のバインド変数の上限を超えないようにする。
  const people = await all<AuditPerson>(db,
    `SELECT ids.value AS id, COALESCE(u.name, d.name) AS name, COALESCE(u.email, d.email) AS email,
       CASE
         WHEN m.user_id IS NOT NULL THEN 'member'
         WHEN u.id IS NOT NULL THEN 'left'
         WHEN d.id IS NOT NULL THEN 'deleted'
         ELSE 'purged'
       END AS status
     FROM json_each(?) ids
     LEFT JOIN users u ON u.id = ids.value
     LEFT JOIN members m ON m.user_id = u.id AND m.workspace_id = ?
     LEFT JOIN deleted_users d ON d.id = ids.value`, JSON.stringify(uniqueIds), workspaceId);
  return new Map(people.map((person) => [person.id, person]));
}

interface AuditRow {
  id: string;
  action: AuditAction;
  actor_id: string | null;
  via: string | null;
  target_type: string | null;
  target_id: string | null;
  data: string;
  ip_address: string | null;
  created_at: number;
}

function parseData(json: string): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(json);
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch {
    // 壊れたデータは空として返す。
  }
  return {};
}

export async function listAuditLogs(c: Context<AppEnv>): Promise<Response> {
  if (c.get("role") !== "admin") return c.json({ error: "監査ログは管理者だけが見られます" }, 403);
  const { limit: rawLimit, before, action, actor } = c.req.query();
  const requested = Number(rawLimit ?? 50);
  const limit = Number.isNaN(requested) ? 50 : Math.max(1, Math.min(100, Math.trunc(requested)));
  const workspaceId = c.get("workspace").id;
  const conditions = ["workspace_id = ?"];
  const params: (string | number)[] = [workspaceId];
  if (action !== undefined) {
    if (!Object.hasOwn(AUDIT_ACTION_LABELS, action)) return c.json({ error: "監査ログの操作が不正です" }, 400);
    conditions.push("action = ?");
    params.push(action);
  }
  if (actor !== undefined) {
    conditions.push("actor_id = ?");
    params.push(actor);
  }
  if (before !== undefined) {
    const cursor = /^(\d+)\.([\s\S]+)$/.exec(before);
    if (!cursor || !Number.isSafeInteger(Number(cursor[1]))) return c.json({ error: "監査ログのカーソルが不正です" }, 400);
    conditions.push("(created_at, id) < (?, ?)");
    params.push(Number(cursor[1]), cursor[2]);
  }
  const db = c.env.DB;
  const rows = await all<AuditRow>(db,
    `SELECT * FROM audit_logs WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`,
    ...params, limit + 1);
  const hasNext = rows.length > limit;
  if (hasNext) rows.pop();
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.actor_id !== null) ids.add(row.actor_id);
    if (row.target_type === "user" && row.target_id !== null) ids.add(row.target_id);
  }
  const people = await resolvePeople(db, workspaceId, ids);
  const last = rows.at(-1);
  const body: AuditLogListResponse = {
    entries: rows.map((row) => ({
      id: row.id,
      action: row.action,
      actor: row.actor_id === null ? null : people.get(row.actor_id) ?? null,
      via: row.via,
      targetType: row.target_type,
      targetId: row.target_id,
      targetUser: row.target_type === "user" && row.target_id !== null ? people.get(row.target_id) ?? null : null,
      data: parseData(row.data),
      ipAddress: row.ip_address,
      createdAt: row.created_at,
    })),
    nextCursor: hasNext && last ? `${last.created_at}.${last.id}` : null,
  };
  return c.json(body);
}
