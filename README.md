# codex-usage

OpenAI Codex の使用状況を、Claude Code の入力欄の下（モデル名の隣）に1行で表示する mod です。

```
Codex: gpt-6.2-astra | Today 12.3k tok | Limit left 64% | Last 16:09
```

## 表示する内容

- **Codex: …** Codex が今使っているモデル（最新の会話の記録から。記録がなければ `config.toml` の設定）
- **Today** 今日 Codex が使ったトークン数（Codex が自動で動かす確認役の分も含みます）
- **Limit left** 使用上限の残り（%）。Codex の記録にある上限のうち、残りが少ないほうです。リセット時刻を過ぎていたら 100% と表示します
- **Last** 最後に Codex を使った時刻（今日なら時刻だけ、それより前なら日付も）

`/codex` と打つと、考える深さ、最新の会話のトークン数、上限の期間とリセット時刻も含めて詳しく表示します。

## オン・オフ

- `/codex off` で表示を隠します（すべての会話に効きます）。
- `/codex on` でまた表示します。
- mod ごと止めるときは、下の「外し方」を使ってください。

## 入れ方

ターミナルで次の2つを順に実行してください。

```
claude plugin marketplace add pooh9135/codex-usage
```

```
claude plugin install codex-usage@my-mods-codex-usage
```

そのあと Claude Code で `/reload-plugins` を実行するか、Claude Code を開き直してください。

外し方:

```
claude plugin uninstall codex-usage@my-mods-codex-usage
```

## しくみ

- Codex 自身の記録 `~/.codex/sessions/年/月/日/rollout-*.jsonl` と、`~/.codex/config.toml` のモデルの行だけを読みます（`CODEX_HOME` を設定していればその場所）。
- 1分ごとに、ファイルの増えた分だけを読みます。フォルダの一覧は5分ごとに取り直します。全部の記録を毎回読み直すことはしません。
- 4MB を超える記録ファイルは、必要な行だけを取り出す小さなコマンド（Windows では PowerShell、それ以外では `tail` と `grep`）で読みます。
- 記録が見つからないときや形式が違うときは `Codex: N/A` と表示します。

## 安全について

- `~/.codex` の中のファイルは**読むだけ**で、書き換えも削除もしません。
- ログイン情報や API キーのファイルは開きません。`config.toml` も、モデルと考える深さの行以外は使いません。

## 動作確認

- Codex CLI 0.166（Codex デスクトップ版）の記録で確かめています。Codex の記録の形式が変わると、表示できなくなることがあります。
- Claude Code デスクトップアプリ（Windows）で使っています。
- テスト: `claude plugin test <このフォルダ>`

## ライセンス

MIT
