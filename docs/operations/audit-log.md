# 監査ログを調べる

Sen のアプリ内では、ワークスペースの管理者も含めて誰も監査ログを閲覧できません。Cloudflare の権限を持つ Sen の運用者だけが、リポジトリの `bun run audit-log` を使って D1 から読み取ります。

## 記録される操作

- ワークスペースを作成
- ワークスペースを削除
- 名前を変更
- 利用できるドメインを変更
- 招待を受けて参加
- 権限を変更
- メンバーを外す
- 招待
- 招待を再送
- 招待を取り消し
- AI 連携トークンを発行
- AI 連携トークンを削除
- OAuth による AI 連携を接続
- OAuth による AI 連携を解除
- GitHub のトークンを登録（`github.connect`）
- GitHub のトークンを差し替え（`github.token_replace`）
- GitHub の接続を解除（`github.disconnect`。接続の行は残して「解除済み」にし、環境変数のトークンにも戻りません。つなぎ直すと `github.connect` が残ります）
- GitHub のトークンが無効になった（`github.token_invalid`）
- GitHub のトークンが期限切れになった（`github.token_expired`）
- GitHub リポジトリを連携
- GitHub リポジトリの連携設定を変更
- GitHub リポジトリの連携を解除
- アカウント削除
- 削除したアカウントの Google アカウントで再登録

GitHub のトークンは、どの記録にも残しません。残すのは、GitHub のユーザー名、連携先、トークンの末尾 4 文字、管理者が入れた期限だけです。`github.token_invalid`（GitHub が 401 を返した）と `github.token_expired`（期限を過ぎた）は、Sen が自動で行う操作なので、実行者（`actor_id`）は `null` です。

監査ログは 1 年間保存します。削除済みユーザーの身元は、そのユーザーの `purge_after` まで保存します。

アカウント削除と同じトランザクションで、R2 の添付削除、同期配信、GitHub の hook の削除（`github_hook`。リポジトリごとに 1 件。トークンは暗号化したまま持ち、404 は成功とみなします）を `cleanup_jobs` に予約します。成功した予約は消え、失敗した予約は `attempts` と `last_error` を残し、10 分ごとの定期処理が `next_at` を過ぎたものを再試行します。R2 のバインディング `FILES` が無いときは失敗として予約を残します。

実行者と、対象がユーザーである場合の対象者には、読み取り時点の状態が付きます。

| 状態 | 意味 |
| --- | --- |
| `member` | 現在、そのログのワークスペースに所属しています。アカウント単位のログでは、ユーザーが存在すればこの状態になります。 |
| `left` | ユーザーは存在しますが、そのワークスペースから退出しています。 |
| `deleted` | アカウントは削除済みで、保存された身元を確認できます。 |
| `purged` | 保存期間切れなどで身元が見つかりません。 |
| システム（`actor_id` が `null`） | OAuth 接続の自動失効や、GitHub のトークンの無効・期限切れの検知のように、Sen が安全のために実行した処理です。 |

## 準備

Cloudflare ダッシュボードで、対象アカウントの **D1 の Read 権限だけ**を持つ API トークンを作成します。手元の環境変数に、トークンを `CLOUDFLARE_API_TOKEN`、対象のアカウント ID を `CLOUDFLARE_ACCOUNT_ID` として設定します。D1 への書き込みには Edit 権限が必要なので、この読み取り専用トークンではデータを書き換えられません。[Cloudflare D1 の権限](https://developers.cloudflare.com/d1/platform/release-notes/)・[API トークンの権限一覧](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)

Read 権限だけのトークンで `SELECT` が動くことは、本番で使う前に一度確かめてください。

## 読み取り例

Sen のリポジトリのルートで実行します。Cloudflare 上の D1 を読むときは `--remote`、ローカルの D1 を読むときは `--local` を指定します。ローカルで保存先を指定する場合は `--local --persist-to <dir>` を使います。

| 調べたいこと | コマンド |
| --- | --- |
| 直近 7 日の操作 | `bun run audit-log -- --remote --since 7d` |
| 特定のワークスペース | `bun run audit-log -- --remote --workspace acme --since 7d` |
| 特定の人の操作 | `bun run audit-log -- --remote --actor user@example.com --since 24h` |
| アカウント単位の操作 | `bun run audit-log -- --remote --account-only --since 7d` |
| JSON 形式 | `bun run audit-log -- --remote --workspace acme --since 2026-12-01 --until 2026-12-09 --json` |

`--actor` にはユーザー ID（UUID）も使えます。操作の種類で絞る場合は、たとえば `--action member.remove` を指定します。日付は日本時間の 0 時です。開始日時は含み、終了日時は含みません。

新しい順に既定で 100 件を表示します。件数は `--limit` で 1〜500 件に変更できます。続きがある場合は、表示されたカーソルを同じ条件のコマンドに `--before <cursor>` として追加します。JSON では `entries` に行が入り、`nextCursor` が `null` のときは最後のページです。

## Claude Code のクラウドセッション

クラウド環境のネットワークアクセスで `api.cloudflare.com` を許可し、同じホスト向けのネットワークシークレットに D1 Read トークンを登録します。リクエストの `Authorization` ヘッダーが `Bearer <トークン>` になるようにプロキシを設定します。セッションでは `CLOUDFLARE_API_TOKEN` に実際のトークンを入れず、ダミー値を設定します。プロキシが送信時にヘッダーを差し替えます。`CLOUDFLARE_ACCOUNT_ID` には対象のアカウント ID を設定します。[Claude Code のクラウド環境](https://code.claude.com/docs/en/claude-code-on-the-web)

## 取り扱い

出力には、名前・メールアドレス・IP アドレスが含まれます。調査に必要な期間と対象に絞って読み取り、出力を外部のサービスやチャットに貼らないでください。
