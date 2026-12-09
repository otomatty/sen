import { create } from "zustand";
import type { GitHubConnection } from "../../shared/types";
import { api } from "../lib/api";

/** 期限が近いとみなす日数 */
export const GITHUB_EXPIRY_WARN_DAYS = 14;

interface GitHubConnectionState {
  wsKey: string | null;
  connection: GitHubConnection | null;
  /** 管理者だけが呼ぶ。失敗したら null（帯は出さない） */
  load: (wsKey: string) => Promise<GitHubConnection | null>;
  set: (wsKey: string, connection: GitHubConnection | null) => void;
  clear: () => void;
}

export const useGitHubConnection = create<GitHubConnectionState>((set) => ({
  wsKey: null,
  connection: null,
  load: async (wsKey) => {
    try {
      const connection = await api<GitHubConnection>(`/api/github/connection?ws=${encodeURIComponent(wsKey)}`);
      set({ wsKey, connection });
      return connection;
    } catch {
      set({ wsKey, connection: null });
      return null;
    }
  },
  set: (wsKey, connection) => set({ wsKey, connection }),
  clear: () => set({ wsKey: null, connection: null }),
}));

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
