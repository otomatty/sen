import type { Context } from "hono";
import type { AuditAction } from "../shared/audit";
import { stmt } from "./db";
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

/** condition が true の場合は、同じ batch の変更文の直後に置く */
export function auditStatement(
  db: D1Database,
  entry: AuditEntryInput,
  condition: boolean | [sql: string, ...params: (number | string)[]] = false,
): D1PreparedStatement {
  const where = Array.isArray(condition) ? condition[0] : condition ? "changes() > 0" : "";
  const params = Array.isArray(condition) ? condition.slice(1) : [];
  return stmt(
    db,
    `INSERT INTO audit_logs (id, workspace_id, actor_id, via, action, target_type, target_id, data, ip_address, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${where ? ` WHERE ${where}` : ""}`,
    crypto.randomUUID(), entry.workspaceId, entry.actorId, entry.via ?? null, entry.action,
    entry.targetType ?? null, entry.targetId ?? null, JSON.stringify(entry.data ?? {}), entry.ip ?? null,
    entry.now ?? Date.now(), ...params,
  );
}

/** 取り消しと同じ batch で、招待を更新・削除する直前に置く */
export function invitationRevocationAuditStatement(
  db: D1Database,
  where: string,
  params: unknown[],
  entry: Pick<AuditEntryInput, "workspaceId" | "actorId" | "ip" | "via" | "now">,
  reason: "account_deleted" | "domain_restricted" | "member_removed" | "replaced",
): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO audit_logs (id, workspace_id, actor_id, via, action, target_type, target_id, data, ip_address, created_at)
     SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2)
       || '-' || substr('89ab', (random() & 3) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
       workspace_id, ?, ?, 'invitation.revoke', 'invitation', id, json_object('email', email, 'reason', ?), ?, ?
     FROM invitations WHERE (${where}) AND accepted_at IS NULL AND revoked_at IS NULL`,
  ).bind(entry.actorId, entry.via ?? null, reason, entry.ip ?? null, entry.now ?? Date.now(), ...params);
}

export function requestIp(c: Context<AppEnv>): string | null {
  return c.req.header("cf-connecting-ip") ?? null;
}
