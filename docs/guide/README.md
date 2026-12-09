# 利用者向けガイド

Sen を使う人向けの説明です。開発の手順は、リポジトリ直下の README にあります。

このファイルは、AI アシスタントの知識には入れません。

## 目次

- [はじめに](01-basics.md)
- [課題の作成と編集](02-issues.md)
- [一覧とボード](03-lists.md)
- [受信トレイと自分の課題](04-inbox.md)
- [プロジェクト](05-projects.md)
- [サイクル](06-cycles.md)
- [進捗](07-progress.md)
- [検索・コマンドパレット・キーボード](08-search.md)
- [設定](09-settings.md)
- [AI ツールとの連携](10-ai.md)
- [アプリ・オフライン・同期](12-app.md)
- [使い方動画と AI アシスタント](13-help.md)
- [GitHub 連携](14-github.md)
- [Google Chat 連携](15-google-chat.md)

## 更新のルール

利用者向けの説明はここだけに書く。README には書かない。

画面や操作を変えたら、同じ変更でこのガイドも直してください。

ボタンの名前、画面の名前、ショートカットは、アプリの表示と揃えてください。

`bun run assistant:check` が、ガイドに書かれていない画面を見つけます。問題があれば、一覧を出して終了コード 1 で止まります。

`bun run assistant:knowledge` は、同じ確認に加えて、AI に渡す知識を `.tmp/assistant-knowledge.md` に書き出します。
