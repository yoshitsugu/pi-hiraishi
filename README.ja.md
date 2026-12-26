# pi Hiraishi

[English](README.md) | 日本語

[Anthropic Sandbox Runtime](https://github.com/anthropics/sandbox-runtime)（SRT）で、piのファイル操作とHTTP通信を隔離します。
セッションごとにアクセス権限を設定し、通常のツール実行では都度の承認を求めません。

## しくみ

- **ツールはサンドボックスで動きます。** piのファイル操作とシェルのツールは、SRTの中で動きます。セッションの作業ディレクトリは読み書きでき、それ以外のパスは、設定か、piの起動時の`--hiraishi-grants`で許可します。ディレクトリの読み取りは、セッションの途中の求めでも開けます。
- **通信はモードに従います。** 既定のモード`allowlist`では、`network.allow`に書いたホスト（既定は空）へ、HTTPS（443番）のGETとHEADだけが通ります。モードは`/hiraishi`で切り替えます。
- **足りない権限は、エージェントが求めます。** 宛先やメソッドを拒否されたエージェントは、`hiraishi_request`で期限つきの付与を求められます。付与には`get`（GETとHEAD）と`send`（すべてのメソッド）があります。`get`は監査役（モデルの呼び出し1回）が判断するか、利用者に回します。`send`は利用者だけが決めます。`read`は作業ディレクトリの外のディレクトリを開く付与で、パスの上限の内側なら確認なしで通り、外側なら利用者が決めます。
- **委譲はセッションの内側に収めます。** サブエージェントとhost commandの子は親の現在のモードで始まり、それを超える要求は利用者に確認します。パスはパスの上限（設定の許可と`maxReadOnly`、`maxReadWrite`）に照らし、サブエージェント、host commandの子、`--hiraishi-grants`で起動したpiは通信の上限（`maxNetworkMode`）にも照らします。上限を超える分は、利用者の承認を求めるか、拒否します。
- **作業者の確認は親の画面に出ます。** host commandの子の承認ダイアログは経路で中継され、親の画面に1つずつ出ます。`--print`の作業者も含め、作業者のタブには出しません。経路か親の画面が使えないときは、利用者の拒否として覚えずに要求を拒否します。詳しくは[作業者のダイアログ](docs/host-commands.ja.md#作業者のダイアログ)を参照してください。
- **host commandはhost側のプログラムを動かします。** サンドボックスから届かないhost側のプログラムを、宣言したとおりに動かします。エージェントが渡せるのはプレースホルダの値だけです。

## インストール

必要なもの：Linux（x86-64またはARM64）、Node.js 22.19以上、pi 1.11.x、bubblewrap、socat、ripgrep。ユーザー名前空間を使える環境で動作します。SRTは0.0.81に固定しています。

```sh
pi install git:github.com/yoshitsugu/pi-hiraishi
```

- Hiraishi本体、依存ライブラリ、Node、設定ファイル、`hostCommands`のプログラムは、作業ディレクトリ、`readWrite`、`maxReadWrite`の外に置いてください。
- このリポジトリを開発する場合も、別途インストールしたコピーを使います。
- 隔離に失敗した場合、ツールの実行は拒否されます。隔離せずに動かす代わりの手段はありません。

## 設定

`~/.pi/agent/hiraishi/config.json`に保存します。`HIRAISHI_CONFIG`でパスを変更でき、ファイルがなければ既定値を使います。[config.sample.json](config.sample.json)はコメントつきのひな形です。たとえば次のように書きます。

```json
{
  "readOnly": ["~/src/docs"],
  "network": { "allow": ["registry.npmjs.org"] }
}
```

許可先には、存在するディレクトリを指定します。存在しないと、サンドボックスが起動せず、ツールは拒否されます。

多くのセッションで使う項目：

| 項目 | 用途 |
| --- | --- |
| `readOnly` | 参照用リポジトリ、ドキュメント、skills、ツールチェーンなど（読み取りのみ）。 |
| `readWrite` | キャッシュなど、ツールが変更してよいディレクトリ。 |
| `denyRead` | `.env`など、読ませないファイルやディレクトリ。 |
| `network` | 通信の宛先の一覧`allow`と`deny`。 |

設定を変更したら、新しいセッションか`/reload`で反映されます。Hiraishiを更新したときは、動いている作業者を終わらせ、動いている親もすべて`/reload`するか再起動してから、作業者を親から起動し直してください。動かしたままの作業者は親につながり直さず、親の`off`も届きません。設定項目の一覧、パスの書き方、保護する名前は[設定](docs/configuration.ja.md)にあります。

## コマンド

| コマンド | 働き |
| --- | --- |
| `/hiraishi` | このセッションのモード、期限内の付与、保留になった要求、持っている指示の件数、ホストの操作の辞書を表示します。 |
| `/hiraishi off` | 許可の一覧（`network.allow`）も期限内の付与も拒否し、走っているツール、サブエージェントのサンドボックス、ホストの操作を止め、`/hiraishi on`か別のモードを選ぶまでホストの操作を実行しません。実行中のhost commandは止まりません。offは、このセッションへの[経路](docs/host-commands.ja.md#親への経路)を持つ作業者にも届きます。offのまま`/tree`で移動したときは戻り方を1回知らせます。親がoffの間は、`/hiraishi on`を案内せず、親offの戻り方を案内します。 |
| `/hiraishi on` | [決め方の規則](docs/network.ja.md#モードとhiraishi)に従って覚えているモードに戻します。何も選んでいないときの戻り先は設定のモードで、設定が`off`のときだけ`allowlist`です。セッションの上限は超えません。`/tree`と、セッションの切り替え中に打ったoffの扱いも同じ節にあります。 |
| `/hiraishi <mode>` | `off`、`allowlist`、`http-get`、`http-all`に、`maxNetworkMode`まで切り替えます。実行中のツールと接続は止まります。 |
| `/hiraishi allow <符号>`、`/hiraishi deny <符号>` | ダイアログが[時間切れになった要求](docs/network.ja.md#時間内に答えなかった要求)を、作業者の分も含めて決めます。許可すると規則を通し直し、求めたエージェントを再び動かします。 |
| `/hiraishi revoke <名前>` | 全プロジェクトから、辞書のホストの操作を取り消します。 |

`/hiraishi-network`は同じコマンドの古い名前です。詳しくは[ネットワーク](docs/network.ja.md)を参照してください。

## ツール

`read`、`write`、`edit`、`bash`と`!` / `!!`コマンドは、同じサンドボックスで動きます。`read`と`edit`は、書かれた名前のファイルだけを開きます。サンドボックスの中からは「無いファイル」と「隠されたファイル」を区別できない場合があるため、似た綴り（アクセント、引用符、Unicodeの空白）を探すpiの機能は働きません。
未対応のカスタムツールは拒否します。

- ファイル操作は1ファイル32 MiBまでです。
- シェルコマンドの制限時間は既定120秒で、指定すれば最長1時間です。
- 完了やキャンセルで子プロセスも止まるため、常駐するバックグラウンドサーバーは使えません。

Hiraishiは、エージェント向けに3つのツールを加えます。

| ツール | 用途 |
| --- | --- |
| `hiraishi_request` | ホストへの`get`や`send`の付与（[ネットワーク](docs/network.ja.md)）と、ディレクトリの`read`の付与（[設定](docs/configuration.ja.md#セッションの途中でディレクトリを開く)）を求めます。ホストの操作の提案と実行にも使います（[ホストの操作の辞書](docs/host-operations.ja.md)）。 |
| `hiraishi_subagent` | 独立したサンドボックスで子を動かします（[サブエージェント](docs/subagents.ja.md)）。 |
| `hiraishi_host` | `hostCommands`で宣言したhost側のプログラムの操作を呼びます（[host command](docs/host-commands.ja.md)）。 |

## 注意点

- 書き込みはホストの実ファイルに反映されます。失いたくない作業は、別のコピーを残してください。
- 既定で`.git`と`.pi`を保護します。`git commit`・`git add`・`git init`・`git stash`などリポジトリを変える操作と、プロジェクトの`.pi`の編集は、サンドボックスの中では失敗します。host commandで実行してください（[設定](docs/configuration.ja.md#安全と保護する名前)）。
- **GETでも、情報の送信やリモートの状態変更は起こり得ます。** 読み取れる内容はモデルのプロバイダーに送信される場合があり、モデルのプロバイダーとの通信は`off`でも使えます（[ネットワーク](docs/network.ja.md)）。
- pi本体とインストール済みの拡張は、信頼するホストのコードとして扱います。保護の範囲と制約の詳細は、[SECURITY.md](SECURITY.md)を参照してください。

## ドキュメント

| 文書 | 内容 |
| --- | --- |
| [設定](docs/configuration.ja.md) | 設定項目の一覧、パスの上限、パスの書き方、`read`の付与、保護する名前。 |
| [ネットワーク](docs/network.ja.md) | ネットワークモード、`/hiraishi`、許可と拒否の一覧、`get`と`send`の付与、監査役。 |
| [サブエージェント](docs/subagents.ja.md) | `hiraishi_subagent`の`review`と`work`のモード、受け継ぐ付与、権限の足し方と絞り方。 |
| [host command](docs/host-commands.ja.md) | `hostCommands`と`hiraishi_host`のプレースホルダ、子の起動、`env`、`delegable`。 |
| [利用者の指示の記録](docs/instructions.ja.md) | 利用者が打った文の記録と、子への受け渡し。 |
| [ホストの操作の辞書](docs/host-operations.ja.md) | エージェントが提案し実行するホストの操作と、それを認める者。 |
| [コマンドラインからの権限付与](docs/command-line-grants.ja.md) | `--hiraishi-grants`でセッション単位の権限を付けてpiを起動する方法。 |
| [SECURITY.md](SECURITY.md) | 保護の範囲と制約。 |

## 開発

```sh
npm ci --ignore-scripts
npm run lint
npm run typecheck
npm test
```

- `HIRAISHI_REQUIRE_SANDBOX=1`：サンドボックスの前提が足りないとき、テストを失敗させます。
- `HIRAISHI_TEST_SOCAT=/absolute/path/to/socat`：テスト専用のsocatを指定します。
