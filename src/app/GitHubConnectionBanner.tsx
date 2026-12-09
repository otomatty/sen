import { useEffect } from "react";
import { Link } from "react-router";
import { TriangleAlert } from "lucide-react";
import { daysUntil, connectionKind, useCurrentGitHubConnection, useGitHubConnection } from "../store/githubConnection";
import { useIsAdmin } from "./hooks";

/** 管理者にだけ、GitHub の接続が止まっているとき・期限が近いときに出す */
export function useGitHubBannerKind(ws: string | undefined): "invalid" | "expiring" | null {
  const connection = useCurrentGitHubConnection(ws);
  const kind = connectionKind(connection);
  return kind === "invalid" || kind === "expiring" ? kind : null;
}

/** ワークスペースを開いたとき、管理者なら接続の状態を取る（管理者でなければ呼ばない） */
export function useLoadGitHubConnection(ws: string | undefined, ready: boolean) {
  const admin = useIsAdmin();
  const load = useGitHubConnection((s) => s.load);
  const clear = useGitHubConnection((s) => s.clear);
  useEffect(() => {
    if (typeof __SEN_DEMO__ !== "undefined" && __SEN_DEMO__) return;
    if (!ws || !ready || !admin) {
      clear();
      return;
    }
    void load(ws);
  }, [ws, ready, admin, load, clear]);
}

export function GitHubConnectionBanner({ ws }: { ws: string }) {
  const kind = useGitHubBannerKind(ws);
  const connection = useCurrentGitHubConnection(ws);
  const admin = useIsAdmin();
  if (!admin || !kind || !connection) return null;
  const days = daysUntil(connection.expiresAt);
  return (
    <div className="github-banner" role="alert" data-testid="github-connection-banner" data-kind={kind}>
      <TriangleAlert size={14} aria-hidden />
      <span>{kind === "invalid" ? "GitHub のトークンが使えないため、同期を止めています。" : `GitHub のトークンが あと ${days} 日で切れます。`}</span>
      <Link to={`/${ws}/settings/workspace`} data-testid="github-connection-banner-link">
        設定を開く
      </Link>
    </div>
  );
}
