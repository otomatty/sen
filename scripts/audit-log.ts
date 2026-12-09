import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { AUDIT_ACTION_LABELS, type AuditAction, type AuditPersonStatus } from "../shared/audit";
import { auditPage, buildAuditQuery, type AuditRow } from "../shared/audit-query";

const HELP = `使い方
  bun run audit-log -- --remote [オプション]
  bun run audit-log -- --local [--persist-to <dir>] [オプション]

オプション
  --workspace <url_key>      ワークスペースを指定
  --account-only            アカウント単位の操作だけを表示
  --actor <UUID|email>      実行した人を指定
  --action <操作>           例 member.remove
  --since <7d|24h|日付|ミリ秒>  開始日時を含める（YYYY-MM-DD は日本時間の 0 時）
  --until <7d|24h|日付|ミリ秒>  終了日時を含めない（YYYY-MM-DD は日本時間の 0 時）
  --limit <1〜500>          既定は 100 件
  --before <カーソル>       前の結果の続きを表示
  --json                    JSON で表示
  --help                    この使い方を表示`;

function parseTime(value: string | undefined, option: string, now: number): number | undefined {
  if (value === undefined) return undefined;
  if (/^-?\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  const relative = /^(\d+)([dh])$/.exec(value);
  if (relative) {
    const offset = Number(relative[1]) * (relative[2] === "d" ? 86_400_000 : 3_600_000);
    if (Number.isSafeInteger(offset) && Number.isSafeInteger(now - offset)) return now - offset;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const midnight = Date.parse(`${value}T00:00:00Z`);
    if (Number.isFinite(midnight) && new Date(midnight).toISOString().slice(0, 10) === value) {
      return midnight - 9 * 3_600_000;
    }
  }
  throw new Error(`${option} は 7d、24h、YYYY-MM-DD またはミリ秒の整数で指定してください`);
}

const statusSuffix: Record<AuditPersonStatus, string> = {
  member: "", left: " [退出]", deleted: " [削除済み]", purged: " [保存期間切れ]",
};
const jst = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo", dateStyle: "short", timeStyle: "medium", hourCycle: "h23",
});

function formatPerson(id: string, name: string | null, email: string | null, status: AuditPersonStatus | null) {
  const person = [name, email && `<${email}>`].filter(Boolean).join(" ");
  return (person || id) + statusSuffix[status ?? "purged"];
}

function printEntry(row: AuditRow) {
  const actor = row.actor_id === null ? "システム" : formatPerson(row.actor_id, row.actor_name, row.actor_email, row.actor_status);
  let target = "—";
  if (row.target_id) {
    target = row.target_type === "user"
      ? formatPerson(row.target_id, row.target_name, row.target_email, row.target_status)
      : `${row.target_type ?? "—"}:${row.target_id}`;
  }
  const workspace = row.workspace_name ?? row.workspace_id ?? "アカウント";
  console.log([
    jst.format(row.created_at), workspace, actor, AUDIT_ACTION_LABELS[row.action] ?? row.action, target,
    JSON.stringify(JSON.parse(row.data)), row.via ?? "—", row.ip_address ?? "—",
  ].map((value) => value.replace(/[\r\n\t]/g, " ")).join(" | "));
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  const { values } = parseArgs({
    args,
    options: {
      remote: { type: "boolean" }, local: { type: "boolean" }, "persist-to": { type: "string" },
      workspace: { type: "string" }, "account-only": { type: "boolean" }, actor: { type: "string" },
      action: { type: "string" }, since: { type: "string" }, until: { type: "string" },
      limit: { type: "string" }, before: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(HELP);
    return;
  }
  if (Boolean(values.remote) === Boolean(values.local)) throw new Error("--remote または --local のどちらか一方を指定してください");
  const persist = values["persist-to"];
  if (persist !== undefined && (!values.local || !persist.trim())) throw new Error("--persist-to は --local と一緒にディレクトリを指定してください");

  const now = Date.now();
  const since = parseTime(values.since, "--since", now);
  const until = parseTime(values.until, "--until", now);
  const limit = values.limit === undefined ? undefined : /^\d+$/.test(values.limit) ? Number(values.limit) : NaN;
  const { sql } = buildAuditQuery({
    workspace: values.workspace, accountOnly: values["account-only"], actor: values.actor,
    action: values.action as AuditAction | undefined, since, until, limit, before: values.before,
  });
  const connection = values.remote ? ["--remote"] : ["--local"];
  if (persist !== undefined) connection.push("--persist-to", resolve(persist));
  const result = spawnSync("bunx", ["wrangler", "d1", "execute", "sen-db", ...connection, "--json", "--command", sql], {
    encoding: "utf8", shell: false, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    if (result.stderr) process.stderr.write(result.stderr);
    else if (result.error) console.error(result.error.message);
    process.exitCode = 1;
    return;
  }
  const response = JSON.parse(result.stdout) as { results?: AuditRow[]; success: boolean }[];
  if (!Array.isArray(response) || response.length !== 1 || !response[0].success || !Array.isArray(response[0].results)) {
    throw new Error("Wrangler の読み取り結果を取得できませんでした");
  }
  const page = auditPage(response[0].results, limit);
  if (values.json) {
    console.log(JSON.stringify(page, null, 2));
  } else {
    for (const row of page.entries) printEntry(row);
    if (page.nextCursor) {
      const next = ["bun", "run", "audit-log", "--", ...connection];
      if (values.workspace !== undefined) next.push("--workspace", values.workspace);
      if (values["account-only"]) next.push("--account-only");
      if (values.actor !== undefined) next.push("--actor", values.actor);
      if (values.action !== undefined) next.push("--action", values.action);
      if (since !== undefined) next.push(`--since=${since}`);
      if (until !== undefined) next.push(`--until=${until}`);
      if (limit !== undefined) next.push("--limit", String(limit));
      next.push("--before", page.nextCursor);
      console.log("続きは次のコマンドで表示できます。");
      console.log(next.map((arg) => /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`).join(" "));
    }
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
