import initSql from "../migrations/0001_init.sql?raw";
import syncMetaSql from "../migrations/0002_sync_meta.sql?raw";
import relationsSql from "../migrations/0003_issue_relations.sql?raw";
import googleAuthSql from "../migrations/0004_google_auth.sql?raw";
import aiTokensSql from "../migrations/0005_ai_tokens.sql?raw";
import defaultWorkspaceSql from "../migrations/0006_default_workspace.sql?raw";
import invitationsSql from "../migrations/0007_invitations.sql?raw";
import assistantUsageSql from "../migrations/0008_assistant_usage.sql?raw";
import oauthSql from "../migrations/0011_oauth.sql?raw";
import githubSql from "../migrations/0010_github.sql?raw";
import attachmentsSql from "../migrations/0012_attachments.sql?raw";
import googleChatSql from "../migrations/0013_google_chat.sql?raw";
import auditLogsSql from "../migrations/0014_audit_logs.sql?raw";
import cleanupJobsSql from "../migrations/0015_cleanup_jobs.sql?raw";
import githubCredentialsSql from "../migrations/0016_github_credentials.sql?raw";
// sync.ts は db.ts を import する。writeChanges は移行の関数の中でしか呼ばないので、循環しても読み込み時には問題にならない。
import { migrateBodiesToMarkdown } from "./markdown-migration";
import { writeChanges } from "./sync";

type Param = string | number | null;

export async function all<T>(db: D1Database, sql: string, ...params: Param[]): Promise<T[]> {
  const r = await db.prepare(sql).bind(...params).all<T>();
  return r.results ?? [];
}

export async function first<T>(db: D1Database, sql: string, ...params: Param[]): Promise<T | null> {
  return (await db.prepare(sql).bind(...params).first<T>()) ?? null;
}

export async function run(db: D1Database, sql: string, ...params: Param[]): Promise<void> {
  await db.prepare(sql).bind(...params).run();
}

export function stmt(db: D1Database, sql: string, ...params: Param[]): D1PreparedStatement {
  return db.prepare(sql).bind(...params);
}

/** D1 の batch は最大件数に制限があるため、分割して流す */
export async function batch(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  const size = 80;
  for (let i = 0; i < statements.length; i += size) {
    await db.batch(statements.slice(i, i + size));
  }
}

// ---- 自動マイグレーション ----
// wrangler の `d1 migrations apply` と同じ d1_migrations テーブルを使うので、
// どちらの方法で適用しても二重に実行されない。
// 0009 は SQL ファイルを置かない。`wrangler d1 migrations apply` は migrations/ の SQL だけを流すので、
// 本文の HTML → Markdown は新しい Worker が最初のリクエストで行う。
type Migration = { name: string; sql: string } | { name: string; run: (db: D1Database) => Promise<void> };

const MIGRATIONS: Migration[] = [
  { name: "0001_init.sql", sql: initSql },
  { name: "0002_sync_meta.sql", sql: syncMetaSql },
  { name: "0003_issue_relations.sql", sql: relationsSql },
  { name: "0004_google_auth.sql", sql: googleAuthSql },
  { name: "0005_ai_tokens.sql", sql: aiTokensSql },
  { name: "0006_default_workspace.sql", sql: defaultWorkspaceSql },
  { name: "0007_invitations.sql", sql: invitationsSql },
  { name: "0008_assistant_usage.sql", sql: assistantUsageSql },
  {
    name: "0009_markdown_bodies",
    run: (db) =>
      migrateBodiesToMarkdown(db, (wsId) =>
        writeChanges(db, wsId, [{ entity: "workspace", entityId: wsId, op: "upsert" }]),
      ),
  },
  { name: "0010_github.sql", sql: githubSql },
  { name: "0011_oauth.sql", sql: oauthSql },
  { name: "0012_attachments.sql", sql: attachmentsSql },
  { name: "0013_google_chat.sql", sql: googleChatSql },
  { name: "0014_audit_logs.sql", sql: auditLogsSql },
  { name: "0015_cleanup_jobs.sql", sql: cleanupJobsSql },
  { name: "0016_github_credentials.sql", sql: githubCredentialsSql },
];

export function splitSql(sql: string): string[] {
  return sql
    .split("\n")
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n")
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

let migrated: Promise<void> | null = null;

export function ensureMigrated(db: D1Database): Promise<void> {
  if (!migrated) {
    migrated = migrate(db).catch((e) => {
      migrated = null;
      throw e;
    });
  }
  return migrated;
}

async function migrate(db: D1Database) {
  await db
    .prepare(
      "CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    )
    .run();
  const applied = new Set((await all<{ name: string }>(db, "SELECT name FROM d1_migrations")).map((r) => r.name));
  for (const m of MIGRATIONS) {
    if (applied.has(m.name)) continue;
    if ("run" in m) {
      await m.run(db);
      continue;
    }
    const statements = splitSql(m.sql).map((s) => db.prepare(s));
    statements.push(db.prepare("INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)").bind(m.name));
    try {
      await db.batch(statements);
    } catch (e) {
      // 別の Worker が同じ SQL を終えていれば、列の重複で落ちても続ける
      const done = await first<{ name: string }>(db, "SELECT name FROM d1_migrations WHERE name = ?", m.name);
      if (!done) throw e;
    }
  }
}
