import { all, first, run } from "./db";
import type { Env } from "./env";
import { notifyRealtime, writeChanges, type Change } from "./sync";
import { deleteWorkspaceFiles } from "./workspace-delete";

export interface CleanupJob {
  id: string;
  kind: "r2_workspace" | "sync";
  target: string;
  payload: string;
  group_id: string;
  attempts: number;
  next_at: number;
  last_error: string | null;
  created_at: number;
}

export const CLEANUP_CRON = "*/10 * * * *";
const RETRY_INTERVAL = 10 * 60_000;
const MAX_RETRY_INTERVAL = 24 * 60 * 60_000;
const CLEANUP_LIMIT = 50;

export async function runCleanupJob(env: Env, job: CleanupJob): Promise<void> {
  const { DB: db, FILES: files } = env;
  const leaseUntil = Date.now() + RETRY_INTERVAL;
  let claimed = false;
  try {
    // 即時実行と定期実行が重なっても、同じ予約を二重に処理しない。中断時は期限が来れば拾い直せる。
    const claim = await first<{ id: string }>(db,
      `UPDATE cleanup_jobs SET next_at = ?, last_error = NULL
       WHERE id = ? AND next_at = ? AND attempts = ? AND last_error IS ? RETURNING id`,
      leaseUntil, job.id, job.next_at, job.attempts, job.last_error,
    );
    claimed = claim !== null;
    if (!claimed) return;

    if (job.kind === "r2_workspace") {
      if (!files) throw new Error("R2 のバインディング FILES がありません");
      await deleteWorkspaceFiles(files, job.target);
    } else if (await first(db, "SELECT 1 FROM workspaces WHERE id = ?", job.target)) {
      const lastSyncId = await writeChanges(db, job.target, JSON.parse(job.payload) as Change[]);
      await notifyRealtime(env, job.target, lastSyncId)
        .catch((e) => console.error("cleanup realtime notification failed", job.target, e));
    }
    await run(db, "DELETE FROM cleanup_jobs WHERE id = ? AND next_at = ?", job.id, leaseUntil);
  } catch (error) {
    console.error("cleanup job failed", job.kind, job.target, error);
    if (claimed) {
      const delay = Math.min(RETRY_INTERVAL * 2 ** job.attempts, MAX_RETRY_INTERVAL);
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      await run(db,
        "UPDATE cleanup_jobs SET attempts = attempts + 1, last_error = ?, next_at = ? WHERE id = ? AND next_at = ?",
        message, Date.now() + delay, job.id, leaseUntil,
      ).catch((e) => console.error("cleanup retry could not be recorded", job.id, e));
    }
  }
}

export async function runDueCleanupJobs(env: Env, includeFailed = false): Promise<void> {
  const jobs = await all<CleanupJob>(env.DB,
    `SELECT * FROM cleanup_jobs WHERE next_at <= ? ${includeFailed ? "OR last_error IS NOT NULL" : ""}
     ORDER BY next_at, id LIMIT ?`,
    Date.now(), CLEANUP_LIMIT,
  );
  for (const job of jobs) await runCleanupJob(env, job);
}
