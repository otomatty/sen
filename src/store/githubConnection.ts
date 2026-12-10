import { create } from "zustand";
import type { GitHubConnection } from "../../shared/types";
import { ApiError, api } from "../lib/api";

/** 期限が近いとみなす日数 */
export const GITHUB_EXPIRY_WARN_DAYS = 14;

interface GitHubConnectionState {
  wsKey: string | null;
  connection: GitHubConnection | null;
  /** 初回取得に失敗して接続を持てていない */
  failed: boolean;
  /** 管理者だけが呼ぶ。失敗したら null（帯は出さない） */
  load: (wsKey: string) => Promise<GitHubConnection | null>;
  set: (wsKey: string, connection: GitHubConnection | null) => void;
  clear: () => void;
}

/**
 * 読み込みの世代。load の開始・set・clear のたびに進め、
 * 応答が返ったとき世代が変わっていれば捨てる（ワークスペースを切り替えたあとに届く古い応答で上書きしない）
 */
let generation = 0;

export const useGitHubConnection = create<GitHubConnectionState>((set) => ({
  wsKey: null,
  connection: null,
  failed: false,
  load: async (wsKey) => {
    const mine = ++generation;
    try {
      const connection = await api<GitHubConnection>(`/api/github/connection?ws=${encodeURIComponent(wsKey)}`);
      if (mine === generation) set({ wsKey, connection, failed: false });
      return connection;
    } catch (e) {
      if (mine === generation) {
        // 同じワークスペースの再取得で通信エラーや 5xx のときは、直前の接続を保つ。401/403/404 は権限や対象を失ったので null
        const lost = e instanceof ApiError && (e.status === 401 || e.status === 403 || e.status === 404);
        set((s) => (s.wsKey === wsKey && !lost ? { wsKey, connection: s.connection, failed: s.failed } : { wsKey, connection: null, failed: true }));
      }
      return null;
    }
  },
  set: (wsKey, connection) => {
    generation++;
    set({ wsKey, connection, failed: false });
  },
  clear: () => {
    generation++;
    set({ wsKey: null, connection: null, failed: false });
  },
}));

/** 今のワークスペースの接続。ストアが別のワークスペースのものを持っているときは null（まだ読み込んでいない扱い） */
export function useCurrentGitHubConnection(wsKey: string | undefined): GitHubConnection | null {
  return useGitHubConnection((s) => (wsKey && s.wsKey === wsKey ? s.connection : null));
}

/** 期限までの日数（切り上げ）。無期限は null */
export function daysUntil(expiresAt: number | null, now = Date.now()): number | null {
  if (expiresAt == null) return null;
  return Math.max(0, Math.ceil((expiresAt - now) / 86_400_000));
}

export type GitHubConnectionKind = "none" | "env" | "active" | "expiring" | "invalid";

export function connectionKind(c: GitHubConnection | null): GitHubConnectionKind {
  if (!c || c.source === null) return "none";
  if (c.source === "env") return "env";
  if (c.status === "invalid" || c.status === "expired") return "invalid";
  const days = daysUntil(c.expiresAt);
  return days !== null && days <= GITHUB_EXPIRY_WARN_DAYS ? "expiring" : "active";
}
