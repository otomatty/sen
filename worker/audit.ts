import type { Context } from "hono";
import type { AuditAction } from "../shared/audit";
import { batch, stmt } from "./db";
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

export async function recordAudit(db: D1Database, entry: AuditEntryInput): Promise<void> {
  await auditStatement(db, entry).run();
}

export async function recordInvitationRevocations(
  db: D1Database,
  rows: { id: string; email: string }[],
  entry: Pick<AuditEntryInput, "workspaceId" | "actorId" | "ip" | "via" | "now">,
  reason: "domain_restricted" | "member_removed" | "replaced",
): Promise<void> {
  await batch(db, rows.map(({ id, email }) => auditStatement(db, {
    ...entry, action: "invitation.revoke", targetType: "invitation", targetId: id, data: { email, reason },
  })));
}

export function requestIp(c: Context<AppEnv>): string | null {
  return c.req.header("cf-connecting-ip") ?? null;
}
