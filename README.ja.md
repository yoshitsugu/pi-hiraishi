# pi Hiraishi

[English](README.md) | 日本語

[Anthropic Sandbox Runtime](https://github.com/anthropics/sandbox-runtime)（SRT）で、piのファイル操作とHTTP通信を隔離します。
セッションごとにアクセス権限を設定し、通常のツール実行では都度の承認を求めません。

## しくみ

- **ツールはサンドボックスで動きます。** piのファイル操作とシェルのツールは、SRTの中で動きます。セッションの作業ディレクトリは読み書きでき、それ以外のパスは設定で許可します。
- **通信はモードに従います。** 既定のモード`allowlist`では、`network.allow`に書いたホストへ、HTTPSのGETとHEADだけが通ります。モードは`/hiraishi`で切り替えます。
- **足りない権限は、エージェントが求めます。** ホストを拒否されたエージェントは、`hiraishi_request`で期限つきの付与を求められます。`get`はモデルの呼び出し1回の監査役が判断するか、利用者に回します。`send`は利用者だけが決めます。
- **委譲はセッションの上限の内側に収まります。** サブエージェント、host command、`--hiraishi-grants`で起動したpiは上限と照合し、超える分は利用者に確認するか拒否します。

## インストール

必要なもの：Linux（x86-64またはARM64）、Node.js 22.19以上、pi 1.4.x、bubblewrap、socat、ripgrep。ユーザー名前空間を使える環境で動作します。SRTは0.0.81に固定しています。

```sh
pi install git:github.com/yoshitsugu/pi-hiraishi
```

- Hiraishi本体、依存ライブラリ、Node、設定ファイルは、書き込みを許可するディレクトリの外に置いてください。
- このリポジトリを開発する場合も、別途インストールしたコピーを使います。
- 隔離に失敗した場合、ツールの実行は拒否されます。

## 設定

`~/.pi/agent/hiraishi/config.json`に保存します。`HIRAISHI_CONFIG`でパスを変更でき、ファイルがなければ既定値を使います。[config.sample.json](config.sample.json)はコメントつきのひな形です。

多くのセッションで使う項目：

| 項目 | 用途 |
| --- | --- |
| `readOnly` | 参照用リポジトリ、ドキュメント、skills、ツールチェーンなど（読み取りのみ）。 |
| `readWrite` | キャッシュなど、ツールが変更してよいディレクトリ。 |
| `denyRead` | `.env`など、読ませないファイルやディレクトリ。 |
| `network` | 通信の宛先の一覧`allow`と`deny`。 |

設定を変更したら、新しいセッションか`/reload`で反映されます。すべての項目、パスの書き方、保護する名前は[設定](docs/configuration.ja.md)にあります。

## コマンド

| コマンド | 働き |
| --- | --- |
| `/hiraishi` | このセッションのモード、期限内の付与、記録した指示の件数、ホストの操作の辞書を表示します。 |
| `/hiraishi off` | 一覧も期限内の付与も拒否し、走っているツールとサブエージェントのサンドボックスを止めます。 |
| `/hiraishi on` | offの直前に動いていたモードに戻します。 |
| `/hiraishi <mode>` | `off`、`allowlist`、`http-get`、`http-all`に切り替えます。 |
| `/hiraishi revoke <名前>` | 全プロジェクトから、辞書のホストの操作を取り消します。 |

`/hiraishi-network`は同じコマンドの古い名前です。

## ツール

`read`、`write`、`edit`、`bash`と`!` / `!!`コマンドは、同じサンドボックスで動きます。
未対応のカスタムツールは拒否します。

- ファイル操作は1ファイル32 MiBまでです。
- シェルコマンドの制限時間は既定120秒で、指定すれば最長1時間です。
- 完了やキャンセルで子プロセスも止まるため、常駐するバックグラウンドサーバーは使えません。

Hiraishiは、エージェント向けに3つのツールを加えます。

| ツール | 用途 |
| --- | --- |
| `hiraishi_request` | ホストへの`get`や`send`の付与を求めます（[ネットワーク](docs/network.ja.md)）。ホストの操作の提案にも使います（[ホストの操作の辞書](docs/host-operations.ja.md)）。 |
| `hiraishi_subagent` | 独立したサンドボックスで子を動かします（[サブエージェント](docs/subagents.ja.md)）。 |
| `hiraishi_host` | `hostCommands`で宣言したhost側のプログラムの操作を呼びます（[host command](docs/host-commands.ja.md)）。 |

## ドキュメント

| 文書 | 内容 |
| --- | --- |
| [設定](docs/configuration.ja.md) | すべての設定項目、パスの上限、パスの書き方、保護する名前。 |
| [ネットワーク](docs/network.ja.md) | ネットワークモード、`/hiraishi`、許可と拒否の一覧、`get`と`send`の付与、監査役。 |
| [サブエージェント](docs/subagents.ja.md) | `hiraishi_subagent`の`review`と`work`のモード、受け継ぐ付与、権限の足し方と絞り方。 |
| [host command](docs/host-commands.ja.md) | `hostCommands`と`hiraishi_host`のプレースホルダ、子の起動、`env`、`delegable`。 |
| [利用者の指示](docs/instructions.ja.md) | 利用者が打った文の記録と、子への受け渡し。 |
| [ホストの操作の辞書](docs/host-operations.ja.md) | エージェントが提案するホストの操作と、それを認める者。 |
| [コマンドラインからの権限付与](docs/command-line-grants.ja.md) | `--hiraishi-grants`でセッション単位の権限を付けてpiを起動する方法。 |
| [SECURITY.md](SECURITY.md) | 保護の範囲と制約。 |

## 開発

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

- `HIRAISHI_REQUIRE_SANDBOX=1`：サンドボックスの前提が足りないとき、テストを失敗させます。
- `HIRAISHI_TEST_SOCAT=/absolute/path/to/socat`：テスト専用のsocatを指定します。

pi本体とインストール済みの拡張は、信頼するホストのコードとして扱います。
保護の範囲と制約の詳細は、[SECURITY.md](SECURITY.md)を参照してください。
