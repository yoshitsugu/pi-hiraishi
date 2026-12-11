# 設定

[README](../README.ja.md) · [English](configuration.md) | 日本語

`~/.pi/agent/hiraishi/config.json`に保存します（piの設定ディレクトリを変えている場合はその配下）。
`HIRAISHI_CONFIG`でパスを変更でき、JSONコメントも書けます。ファイルがなければ次の既定値を使います。

```json
{
  "maxNetworkMode": "http-all",
  "readOnly": [],
  "readWrite": [],
  "maxReadOnly": [],
  "maxReadWrite": [],
  "denyRead": []
}
```

## 設定項目

セッションの作業ディレクトリは、削除を含めて読み書きできます。それ以外は次の項目で許可します。

| 項目 | 用途 |
| --- | --- |
| `readOnly` | 参照用リポジトリ、ドキュメント、skills、ツールチェーンなど（読み取りのみ）。 |
| `readWrite` | キャッシュなど、ツールが変更してよいディレクトリ。 |
| `denyRead` | `.env`など、読ませないファイルやディレクトリ。存在しないパスも指定できます。 |
| `networkMode` | 起動時のネットワークモード（[ネットワーク](network.ja.md)）。既定は`allowlist`です。 |
| `maxNetworkMode` | 実行中に引き上げられるモードの上限。モードの順は`off` < `allowlist` < `http-get` < `http-all`です。既定は`http-all`で、人間がいつでも引き上げられます。 |
| `network` | 通信の宛先の一覧`allow`と`deny`（[ネットワーク](network.ja.md)）。どちらも既定は空です。 |
| `auditor` | 一覧にない宛先への`get`を判断する者（[監査役](network.ja.md#監査役)）。省略すると、セッションのモデルと思考で監査役を使います。`false`なら利用者が判断します。 |
| `definitionRepeats` | 拒否した定義の求め直しを知らせる回数と時間（[ホストの操作の辞書](host-operations.ja.md)）。既定は10分以内に3回です。 |
| `protectedNames` | 作業ディレクトリと`readWrite`ディレクトリの下でサンドボックスが決して書けない名前。既定は`[".git", ".pi"]`です（[安全と保護する名前](#安全と保護する名前)）。 |
| `socatPath` | socatがPATHにない場合の、socatの絶対パス。 |
| `hostCommands` | エージェントが`hiraishi_host`で呼べるhost側のプログラム（[host command](host-commands.ja.md)）。 |
| `maxReadOnly`<br>`maxReadWrite` | 確認なしで許可できるパスの上限（次の段落）。 |

`maxReadOnly`と`maxReadWrite`は、それ自体では何も許可しません。`--hiraishi-grants`、`hiraishi_subagent`、host commandの`{cwd}`を、確認ダイアログの前に照合するパスの上限を広げます。セッションの作業ディレクトリと、設定の`readOnly`、`readWrite`は、すでにこの上限の内側にあるため、それらへの要求も確認なしで通ります。それらの外にあるパスへの要求を確認なしで通したいときに、ここへ追加します。`maxReadWrite`は読み取りの上限にも含まれます。

socatがPATHにない場合は、`"socatPath": "/absolute/path/to/socat"`を指定します。
設定を変更したら、新しいセッションか`/reload`で反映されます。

## パスの書き方

- 絶対パスか`~/...`で書きます。globは使えません。
- 許可先には、存在するディレクトリを指定します。
- `readOnly`許可が作業ディレクトリや`readWrite`ディレクトリを含んでいても、それらの書き込み可能なルートは書き込み可能なままになり、許可内のその他のパスは読み取り専用です。
- HOME全体や、piの設定ディレクトリ全体は許可できません。必要なサブディレクトリだけを指定してください。

## 安全と保護する名前

- ツールには専用のHOMEと一時ディレクトリを渡し、ホストの環境変数にある認証情報は引き継ぎません。
- 既知の認証情報のパスは自動で読み取り禁止です。許可先にあるそのほかの秘密情報は、`denyRead`で除外してください。
- 書き込みはホストの実ファイルに反映されます。失いたくない作業は、別のコピーを残してください。
- `protectedNames`（既定は`[".git", ".pi"]`）は、作業ディレクトリと`readWrite`ディレクトリの下でサンドボックスが決して書けない名前です。それぞれのルート直下の名前は、存在しなくても書けず作れません。ルートから3階層までに見つかったその名前のエントリは、ファイルでもディレクトリでも丸ごと書けません。照合は大文字小文字を区別しません。追加した名前（`".hg"`、`".svn"`、`".bundle"`など）も同じように守られます。
  - `.git`にはhostのgitが実行するもの（hook、`core.fsmonitor`などの設定、別のgitディレクトリへ転送する`commondir`、submoduleとworktreeのgitディレクトリ）が入っています。作業ツリーのファイルは書き込めて、`git status`・`git diff`・`git log`はリポジトリのルートで動きます（サブディレクトリからは、保護した`.git`をたどってリポジトリを見つけられません）が、`git init`・`git commit`・`git add`・`git stash`などリポジトリを変える操作は失敗します。登録した[host command](host-commands.ja.md)（`hostCommands`と`hiraishi_host`）で実行してください。
  - `.pi`にはpiが起動時に読むもの（プロジェクトの拡張、設定、MCPサーバー、システムプロンプト、テーマ）が入っています。サンドボックスが書けると、次の起動時にホストでコードが実行されます。プロジェクトの`.pi`の編集も登録したhost commandで行います。
- 書き込み可能なディレクトリに、保護する名前のsymlinkがあるとセッションは起動しません。サンドボックスがリンクを消して自分のエントリに置き換えられるためです。実体のディレクトリにしてください。
- 守られないもの：書き込み可能なルートから3階層より深いエントリ、サンドボックスの起動後に現れたエントリ（サンドボックスが作ったものも、セッション中にhostがcloneしたものも）、違う名前が指すメタデータ（Gitの`--separate-git-dir`、`gitdir:`ファイル、`commondir`）。その名前を`protectedNames`に足せば守られます。サンドボックスが書いたディレクトリは信頼できないcheckoutとして扱い、そのような変更の後は新しいセッションを始めてください。プロジェクトの信頼は下のディレクトリにも及ぶので、サンドボックスが書いたサブディレクトリでpiを起動しないでください。
