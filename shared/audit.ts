export const AUDIT_ACTION_LABELS = {
  "workspace.create": "ワークスペースを作成",
  "workspace.rename": "名前を変更",
  "workspace.allowed_domains": "利用できるドメインを変更",
  "member.join": "招待を受けて参加",
  "member.role_change": "権限を変更",
  "member.remove": "メンバーを外す",
  "invitation.create": "招待",
  "invitation.resend": "招待を再送",
  "invitation.revoke": "招待を取り消し",
  "api_token.create": "AI 連携トークンを発行",
  "api_token.delete": "AI 連携トークンを削除",
  "ai_connection.create": "OAuth による AI 連携を接続",
  "ai_connection.delete": "OAuth による AI 連携を解除",
  "github.repo_link": "GitHub リポジトリを連携",
  "github.repo_update": "GitHub リポジトリの連携設定を変更",
  "github.repo_unlink": "GitHub リポジトリの連携を解除",
  "account.delete": "アカウント削除",
} satisfies Record<string, string>;

export type AuditAction = keyof typeof AUDIT_ACTION_LABELS;
export type AuditPersonStatus = "member" | "left" | "deleted" | "purged";

export interface AuditPerson {
  id: string;
  name: string | null;
  email: string | null;
  /** 現在のメンバー、離脱済み、アカウント削除済み、保存期間終了のいずれか */
  status: AuditPersonStatus;
}

export interface AuditLogEntry {
  id: string;
  action: AuditAction;
  actor: AuditPerson | null;
  via: string | null;
  targetType: string | null;
  targetId: string | null;
  /** 対象がユーザーのときだけ解決する */
  targetUser: AuditPerson | null;
  data: Record<string, unknown>;
  ipAddress: string | null;
  createdAt: number;
}

export interface AuditLogListResponse {
  entries: AuditLogEntry[];
  nextCursor: string | null;
}
