# コマンドラインからの権限付与

[README](../README.ja.md) · [English](command-line-grants.md) | 日本語

外側のAIや、シェルスクリプトから、`--hiraishi-grants`でセッション単位の権限を付けて、piを起動できます。

```sh
pi -e /path/to/pi-hiraishi --hiraishi-grants '{"networkMode":"http-get","readOnly":["/docs"],"readWrite":["/cache"],"denyRead":["/project/.env"]}' --print "最新のドキュメントを読んでAPI連携を更新する"
```

JSONで指定できる項目：

| 項目 | 内容 |
| --- | --- |
| `networkMode` | 起動時のモード。 |
| `maxNetworkMode` | この実行の上限。 |
| `readOnly`<br>`readWrite`<br>`denyRead` | 設定ファイルの内容に**追加**されます。設定済みの許可は、ここに書かなくても残ります。`denyRead`は追加だけで、減らせません。 |
| `replace` | `{"readOnly": [...], "readWrite": [...]}`。指定したときだけ、設定の許可を外して置き換えます。`readOnly`と`replace.readOnly`の同時指定はエラーです。置き換えた結果も、セッションの上限（[設定](configuration.ja.md#設定項目)）の内側に収まる必要があります。 |
| `cwd` | 想定する作業ディレクトリ。実際の作業ディレクトリが別の場所に解決されるセッションは、起動を拒否します。 |
| `hostCommands` | 残す設定済みコマンドの名前の一覧。それ以外は外れます。存在しない名前と、`starts`を持つコマンドは拒否します。 |
| `noHostCommands` | `true`で、すべてのhost commandを外します。`hostCommands`と併用すると、その名前だけが残ります。 |

- どの項目も、権限を絞る方向か、設定の上限の内側でしか働きません。`socatPath`、`maxReadOnly`、`maxReadWrite`は指定できません。
- `parent`は、セッションを起動したHiraishiのhost bridgeが書くもので、人が書くものではありません。子が親から引き継ぐもの(保護する名前・書き込み根・想定ディレクトリ)と、親のoffと後から打った指示が届く[親への経路](host-commands.ja.md#親への経路)である`parent.route`を運びます。host commandの`{grants}`に呼び出し側が書いた`parent`は、bridgeが組み直すため子には届きません。コマンドラインに直接書いたときは、`instructions`と同じく、その人の選択です。
- `networkMode`と`maxNetworkMode`は、`{"networkMode":"off","maxNetworkMode":"http-get"}`なら、offで始めて`http-get`まで上げられます。`networkMode`が`maxNetworkMode`を超える指定は拒否します。設定の`maxNetworkMode`を超える値は、ユーザーの承認が必要で、承認された値が上限になります。
- 空の`hostCommands: []`は、`noHostCommands: true`と同じで、すべて外します。
- 空でない`--hiraishi-grants`で起動したセッションは、[ホストの操作の実行](host-operations.ja.md#操作の実行)について利用者に聞きません。人の判断が要る実行は拒否します。別のHiraishiのセッションが起動したときは、そのセッションの作業ディレクトリでだけ操作を実行します。

## 上限を超える要求

- 対話セッションでは、ユーザーに「要求どおり許可 / ベースラインで開始 / 拒否」を確認します。
- 「ベースラインで開始」は、権限を足す分だけを捨てます。`denyRead`の追加、`noHostCommands`、`hostCommands`と`replace`による絞り込み、上限の引き下げは、そのまま適用されます。
- 対話UIがない場合、拒否または不正な要求は、ほかの起動失敗と同じく、理由をstderrに出し、ツールは使えないままになります。piのprintモードとJSONモードは、そのまま文に答え、起動の失敗は終了コードに出ないので、スクリプトではstderrを確かめてください。

grantのパスは、読み込み時とマージ時に正規化します。許可済みのパスの上にsymlinkを被せると、次回のサンドボックス起動が失敗します。決まった権限が、`/hiraishi`（別名`/hiraishi-network`）、サブエージェント、host commandの上限になります。

## セッションを再開するとき

セッションを開き直す方法は、どれも`--hiraishi-grants`を引き継ぎません。piが対応する端末に知らせる再開コマンドも、終了時に表示するコマンドも、`pi --session`や`pi --continue`も同じです。フラグがないと、フラグで決めたこと、つまり足した権限、かけた制限（外れると、前より多くのことができます）、親への経路が失われることになります。打った文も、このセッションの利用者の指示として扱われることになります。

そのためHiraishiは、空でない`--hiraishi-grants`で開いたセッションのログに印を残します。その起動が失敗した場合も同じで、印を付けないのは、値がJSONでないときだけです。そのセッションや、`pi --fork`で作った写しがフラグなしで始まると、ツールは使えないままになり、`/fork`と`/clone`も断り、piに理由を表示します。

- 続けるときは、意図するgrantを付けて、同じフラグでpiを起動し直してください。`'{}'`なら権限は設定ファイルのとおりですが、呼び出し元が始めたセッションとしての扱いは残ります。打った文は利用者の指示として記録されず、人の判断が要るホストの操作の実行は断られます。
- 自分のセッションとして作業するときは、フラグなしで起動したpiで、`/new`か、`/resume`で別のセッションを開いてください。フラグ付きのpiでは、どちらも呼び出し元が始めたセッションになります。
- 別のHiraishiのセッションが起動したセッションは、grantを自分で書き直しても親への経路は戻りません。親から起動し直してください。
- 印は消えません。フラグ付きで起動したpiから開いた、自分のセッションにも付きます。
- この確認が入る前に動いたセッションと、`--no-session`のセッションには、印がありません。`/export`で書き出した枝にも、印がないことがあります。
