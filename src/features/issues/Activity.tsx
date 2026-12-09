import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { Link2, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import type { Activity, Comment } from "../../../shared/types";
import { priorityLabel } from "../../../shared/constants";
import { useData } from "../../store/data";
import { cycleName } from "../../store/selectors";
import { deleteComment, updateComment } from "../../store/actions";
import { isMarkdownBlank, markdownToHtml } from "../../../shared/markdown";
import { formatDate, formatDateTime, identifier, timeAgo } from "../../lib/utils";
import { sanitizeHtml } from "../../lib/sanitize";
import { Avatar, Button, Menu, ViaBadge } from "../../components/ui";
import { StateIcon } from "../../components/pickers";
import { Editor } from "../../components/Editor";
import { useCommentDraft } from "./CommentComposer";
import { useWsPath } from "../../app/hooks";
import { LabelDot, PriorityIcon } from "../../components/icons";

function Name({ id }: { id: string | null | undefined }) {
  const u = useData((s) => (id ? s.users[id] : undefined));
  return <b className="act-name">{u?.name ?? "（退出したメンバー）"}</b>;
}

/** アクティビティ内の課題への参照（クリックで開く） */
function IssueRef({ id }: { id: string }) {
  const issue = useData((s) => s.issues[id]);
  const teams = useData((s) => s.teams);
  const p = useWsPath();
  if (!issue) return <b>（削除された課題）</b>;
  const ident = identifier(issue, teams);
  return (
    <Link to={p(`/issue/${ident}`)} className="act-issue" title={issue.title}>
      {ident}
    </Link>
  );
}

// 日本語の文では助詞の前後に空白を入れない（名前は太字で区別する）
export function ActivityLine({ a }: { a: Activity }) {
  const d = a.data as Record<string, unknown>;
  const states = useData((s) => s.states);
  const projects = useData((s) => s.projects);
  const cycles = useData((s) => s.cycles);
  const labels = useData((s) => s.labels);
  const teams = useData((s) => s.teams);
  const actor = <Name id={a.actorId} />;
  let body: ReactNode = null;
  let icon: ReactNode = null;
  const stName = (id: unknown) => (typeof id === "string" && states[id] ? states[id].name : "（削除されたステータス）");
  switch (a.type) {
    case "created":
      body = <>{actor}が課題を作成しました</>;
      break;
    case "state":
      icon = typeof d.to === "string" && states[d.to] ? <StateIcon stateId={d.to} size={13} /> : null;
      body = (
        <>
          {actor}がステータスを<b>{stName(d.from)}</b>から<b>{stName(d.to)}</b>に変更しました
        </>
      );
      break;
    case "priority":
      icon = <PriorityIcon priority={Number(d.to)} size={13} />;
      body = (
        <>
          {actor}が優先度を<b>{priorityLabel(Number(d.to))}</b>に設定しました
        </>
      );
      break;
    case "assignee":
      body = !d.to ? (
        <>{actor}が担当者を外しました</>
      ) : d.to === a.actorId ? (
        <>{actor}が自分を担当者にしました</>
      ) : (
        <>
          {actor}が<Name id={String(d.to)} />を担当者にしました
        </>
      );
      break;
    case "labels": {
      const added = (d.added as string[] | undefined) ?? [];
      const removed = (d.removed as string[] | undefined) ?? [];
      const names = (ids: string[]) =>
        ids.map((id) => (
          <span key={id} className="act-label">
            <LabelDot color={labels[id]?.color ?? "#888"} />
            {labels[id]?.name ?? "（削除済み）"}
          </span>
        ));
      body = (
        <>
          {actor}が
          {added.length > 0 && <>ラベル{names(added)}を追加</>}
          {added.length > 0 && removed.length > 0 && "し、"}
          {removed.length > 0 && <>ラベル{names(removed)}を削除</>}
          しました
        </>
      );
      break;
    }
    case "project":
      body = d.to ? (
        <>
          {actor}がプロジェクトを<b>{projects[String(d.to)]?.name ?? "（削除済み）"}</b>に設定しました
        </>
      ) : (
        <>{actor}がプロジェクトから外しました</>
      );
      break;
    case "cycle":
      body = d.to ? (
        <>
          {actor}がサイクルを<b>{cycles[String(d.to)] ? cycleName(cycles[String(d.to)]) : "（削除済み）"}</b>に設定しました
        </>
      ) : (
        <>{actor}がサイクルから外しました</>
      );
      break;
    case "title":
      body = (
        <>
          {actor}がタイトルを「{String(d.from)}」から「{String(d.to)}」に変更しました
        </>
      );
      break;
    case "dueDate":
      body = d.to ? (
        <>
          {actor}が期日を<b>{formatDate(String(d.to), true)}</b>に設定しました
        </>
      ) : (
        <>{actor}が期日を削除しました</>
      );
      break;
    case "estimate":
      body = d.to === null ? (
        <>{actor}が見積もりを削除しました</>
      ) : (
        <>
          {actor}が見積もりを<b>{String(d.to)}ポイント</b>に設定しました
        </>
      );
      break;
    case "parent":
      body = d.to ? (
        <>
          {actor}が親課題を<IssueRef id={String(d.to)} />に設定しました
        </>
      ) : (
        <>{actor}が親課題を解除しました</>
      );
      break;
    case "team":
      body = (
        <>
          {actor}が課題を<b>{teams[String(d.from)]?.name ?? "?"}</b>から<b>{teams[String(d.to)]?.name ?? "?"}</b>に移動しました
        </>
      );
      break;
    case "archived":
      body = <>{actor}が課題を削除しました</>;
      break;
    case "restored":
      body = <>{actor}が課題を復元しました</>;
      break;
    case "relation": {
      const other = <IssueRef id={String(d.issueId)} />;
      const removed = !!d.removed;
      const out = d.dir === "out";
      icon = <Link2 size={13} className="muted" />;
      switch (d.relation) {
        case "blocks":
          body = out ? (
            <>
              {actor}が「{other}をブロックしている」{removed ? "を外しました" : "に設定しました"}
            </>
          ) : (
            <>
              {actor}が「{other}にブロックされている」{removed ? "を外しました" : "に設定しました"}
            </>
          );
          break;
        case "duplicate":
          body = out ? (
            <>
              {actor}がこの課題を{other}の重複{removed ? "から外しました" : "としてマークしました"}
            </>
          ) : (
            <>
              {actor}が{other}をこの課題の重複{removed ? "から外しました" : "としてマークしました"}
            </>
          );
          break;
        default:
          body = (
            <>
              {actor}が{other}との関連{removed ? "を外しました" : "を追加しました"}
            </>
          );
      }
      break;
    }
    case "github": {
      const repo = typeof d.repo === "string" ? d.repo : "";
      const number = typeof d.number === "number" || typeof d.number === "string" ? String(d.number) : "";
      const label = `${repo}#${number}`;
      const rawUrl = typeof d.url === "string" ? d.url : "";
      const href = rawUrl.startsWith("https://") ? rawUrl : "";
      const ref = href ? (
        <a href={href} target="_blank" rel="noopener noreferrer" className="act-issue">
          {label}
        </a>
      ) : (
        <b>{label}</b>
      );
      if (d.action === "created") body = <>{actor}が GitHub に {ref} を作りました</>;
      else if (d.action === "imported") body = <>{actor}が GitHub の {ref} から作りました</>;
      else if (d.action === "linked") body = <>{actor}が GitHub の {ref} と紐づけました</>;
      else if (d.action === "unlinked") body = <>{actor}が GitHub の {ref} との紐づけを外しました</>;
      break;
    }
  }
  return (
    <div className="activity-line" data-testid="activity-line">
      <span className="activity-dot">{icon ?? <span className="dot" />}</span>
      <span className="activity-text">
        {body}{a.via && <ViaBadge via={a.via} />}
        <span className="activity-time" title={formatDateTime(a.createdAt)}>
          ・{timeAgo(a.createdAt)}
        </span>
      </span>
    </div>
  );
}

/** 本文中の「@名前」をメンションとして強調する（タグの中は触らない） */
function highlightMentions(html: string, names: string[]): string {
  if (!names.length || !html.includes("@")) return html;
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`@(${names.sort((a, b) => b.length - a.length).map(esc).join("|")})`, "g");
  return html
    .split(/(<[^>]+>)/)
    .map((part) => (part.startsWith("<") ? part : part.replace(re, '<span class="mention">@$1</span>')))
    .join("");
}

export function CommentCard({ c }: { c: Comment }) {
  const user = useData((s) => s.users[c.userId]);
  const users = useData((s) => s.users);
  const bodyHtml = useMemo(
    () => highlightMentions(sanitizeHtml(markdownToHtml(c.body)), Object.values(users).map((u) => u.name)),
    [c.body, users],
  );
  const meId = useData((s) => s.meId);
  const isAdmin = useData((s) => (s.meId ? s.users[s.meId]?.role === "admin" : false));
  const [menu, setMenu] = useState<DOMRect | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(c.body);
  const [uploading, setUploading] = useState(false);
  useCommentDraft(`edit:${c.id}`, editing && draft !== c.body && !isMarkdownBlank(draft));
  const mine = c.userId === meId;
  return (
    <div className="comment" data-testid="comment">
      <div className="comment-head">
        {c.githubAuthor ? (
          <span className="avatar avatar-github" data-testid="github-comment-avatar" title={`@${c.githubAuthor}（GitHub）`} style={{ width: 20, height: 20 }}>
            GH
          </span>
        ) : (
          <Avatar user={user} size={20} />
        )}
        <b>{c.githubAuthor ? `@${c.githubAuthor}（GitHub）` : (user?.name ?? "（退出したメンバー）")}</b>{c.via && <ViaBadge via={c.via} />}
        <span className="muted" title={formatDateTime(c.createdAt)}>
          {timeAgo(c.createdAt)}
          {c.editedAt ? "（編集済み）" : ""}
        </span>
        <span className="spacer" />
        {(mine || isAdmin) && !editing && (
          <button className="icon-btn" aria-label="コメントのメニュー" data-popover-anchor onClick={(e) => setMenu(menu ? null : e.currentTarget.getBoundingClientRect())}>
            <MoreHorizontal size={15} />
          </button>
        )}
      </div>
      {editing ? (
        <div className="comment-edit">
          <Editor value={draft} onUploadingChange={setUploading} onChange={setDraft} autoFocus onSubmit={() => save()} />
          <div className="comment-edit-actions">
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              キャンセル
            </Button>
            <Button size="sm" variant="primary" onClick={() => save()} disabled={uploading || isMarkdownBlank(draft)} title={uploading ? "添付をアップロード中" : undefined}>
              保存
            </Button>
          </div>
        </div>
      ) : (
        <div className="comment-body prose" dangerouslySetInnerHTML={{ __html: bodyHtml }} />
      )}
      {menu && (
        <Menu
          anchor={menu}
          placement="bottom-end"
          onClose={() => setMenu(null)}
          items={[
            ...(mine
              ? [
                  {
                    label: "編集",
                    icon: <Pencil size={14} />,
                    onSelect: () => {
                      setDraft(c.body);
                      setEditing(true);
                    },
                  },
                ]
              : []),
            { label: "削除", icon: <Trash2 size={14} />, danger: true, onSelect: () => deleteComment(c.id) },
          ]}
        />
      )}
    </div>
  );

  function save() {
    if (uploading || isMarkdownBlank(draft)) return;
    updateComment(c.id, draft);
    setEditing(false);
  }
}
