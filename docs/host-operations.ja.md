# ホストの操作の辞書

[README](../README.ja.md) · [English](host-operations.md) | 日本語

エージェントは、ホストの操作を提案できます。サンドボックスの外、ホストで、あなたの資格情報で動くbashスクリプトです。`hiraishi_request`に`define <名前>`と`definition`を求め、認められた定義は全プロジェクトで共有する辞書に入ります。`run <名前>`で実行し、あなたの指示が求めていれば確認なしで動きます（[操作の実行](#操作の実行)）。普段のgitとGitHubの作業に使える定義は[例](#例)に、流れ全体の試し方は[手元で試す](#手元で試す)にあります。

- 辞書は`~/.pi/agent/hiraishi/operations.json`です（ディレクトリは0700、ファイルは0600）。サンドボックスからは読むことも書くこともできません。
- 名前は英小文字、数字、ハイフンで、英小文字で始まる40文字以内です。定義は、1行の`description`（300文字以内）、`script`（16 KiB以内。タブと改行以外の制御文字は使えません）、`args`（大文字の名前を16個まで。型は`text`、`name`、`int`のどれかで、環境変数として渡します）、`env`（渡すホストの環境変数の名前を16個まで）、`timeoutSeconds`（1〜600、既定は120）です。
- 判断する者：
  - [監査役](network.ja.md#監査役)は定義だけを審査します。エージェントの理由や会話は見ません。`allow`で辞書に入れ、`deny`で拒否し、`escalate`であなたに聞きます。
  - `auditor: false`なら、すべての定義をあなたが判断します。
  - 聞ける画面がないセッションでは、あなたの判断が要る定義を拒否します。bridgeが起動した[host command](host-commands.ja.md)の作業者は親の画面で聞き、`parent`のない手動起動のセッションは自分の画面で聞きます。サブエージェントは定義できません。
  - host commandの子は、起動時に、起動したセッションで拒否された定義を`{grants}`で受け取ります（100件まで。それより多く拒否したセッションは子を起動しません）。子はそれを拒否するのではなく、監査役だけでは辞書に入れず、利用者のダイアログで聞きます。作業者では親の画面へ中継し、そこで許可した定義は、すべてのプロジェクトが共有する辞書に入ります。経路か親の画面がなければ、利用者の拒否として覚えずに拒否します。親が自分には要らないと拒否したものでも、子には人の判断で許可したい場合があるためです。親で拒否していない定義（子の起動後に親で拒否したものを含みます）は、これまでどおり子の監査役が判断します。
- ダイアログには要約が出ます。名前、説明、引数、環境変数、時間の上限、sha256、監査役の所見、エージェントの理由、スクリプトの行数と、ASCII以外の文字の数です（似た形の文字で、ホスト名が別のものに読めることがあるためです）。`スクリプトを読む`を選ぶと、スクリプトの全文を行番号つきで読めます。↑↓とPgUp/PgDnで動かし、EnterかEscでダイアログに戻ります。ダイアログは要求から300秒で閉じ、何も定義しません。選ばずに閉じた場合も何も定義せず、拒否としては覚えません。
- あなたか監査役が拒否した定義は、そのセッションの間、誰にも聞かずに拒否します。別の名前で求められても同じです。監査役があなたに任せた定義は、監査役にもう一度は聞きません。あなたに聞き、聞けないセッションでは拒否します。あなたが拒否したスクリプトは、ほかの項目だけを変えた定義でも、監査役ではなくあなたに聞きます。それ以外の、内容を変えた定義は改めて判断します。同じ定義が10分以内にさらに3回拒否されると、一度だけ知らせます。画面があれば警告で、画面がないセッションとhost commandの子では、セッションのログと要求の結果に残します。回数と時間は`definitionRepeats`で変えられます。

  ```json
  "definitionRepeats": { "count": 3, "minutes": 10 }
  ```

  `count`は1〜100の整数、`minutes`は0より大きく1440以下の数です。設定だけで、`--hiraishi-grants`では指定できません。
- 辞書にある名前は置き換えません。同じ定義をもう一度求めても何も変わらず、同じ名前の別の定義は拒否します。`/hiraishi`で辞書の一覧を見られ、`/hiraishi revoke <名前>`で全プロジェクトから定義を取り消せます。
- 監査役は、次のどれかに当たる定義を拒否します。引数を評価するか、オプションとして渡す。呼んだプログラムが自分で読む変数（`GIT_SSH_COMMAND`、`EDITOR`など）を引数の名前にする。作業ディレクトリのコードを動かす（`npm test`や`make`のようなビルド、テスト、パッケージのスクリプトや、プロジェクトのファイル）。データを送る先を、引数か、サンドボックスが書けるファイルから取る。資格情報を出力するか送る。piやほかのコーディングエージェントを起動する。説明より多くのことをする。1つのリポジトリに固有の値を持つ。gitを呼ぶときは、フック、`core.fsmonitor`、ページャを無効にし、設定を引数から取らず、`-c safe.bareRepository=explicit`を付け、Hiraishiが設定する`GIT_CONFIG_`の変数には手を付けず、作業ディレクトリの下に入れ子になったリポジトリには入りません（`diff.ignoreSubmodules=all`、サブモジュールの再帰なし、入れ子のリポジトリをステージしない）。送る先は、サンドボックスが書けないリポジトリ自身の設定から取ります。pushはブランチのupstreamに送り、エージェントが名前を挙げたリモートには送りません。
- サンドボックスは作業ディレクトリのどこにでもシンボリックリンクを置けます。そのため、`name`型が`.git`そのものを拒んでいても、`x/config`のようなパスが`.git`の中やホストの任意のファイルに届くことがあります。監査役は、作業ディレクトリのファイルを、引数で受け取ったものでもスクリプトに固定したものでも、リンクを通るパスを拒むgitのコマンド以外で読み書きする定義を拒否します。パスの引数はpathspecとして`--`のあとに置き、`git add`（`--renormalize`なし）、`rm --cached`、`status`、`diff`、`log`、`restore`、`checkout`、`ls-files`（`--eol`と`%(eolinfo:worktree)`なし）にだけ渡します。ファイル名を取るオプション（`--output`、`--pathspec-from-file`など）は、どのコマンドでもリンクをたどります。`--cached`なしの`git rm`（リンクの先のファイルを消します）、`git mv`、パスか`--only`を指定した`git commit`、`blame`、`annotate`、`--cached`なしの`grep`、`hash-object`、`diff --no-index`、`cat`、`cp`、リダイレクトはリンクをたどります。パスを渡さないgitのコマンド（`commit`や`switch`など）とブランチ名は対象外です。これはモデルへの指示で、Hiraishiが確かめるものではありません。
- 辞書にすでにある定義は、それを認めた版の規則で確かめたものです。今の規則で確かめ直すには、取り消して、エージェントにもう一度定義させてください。
- 各定義には、定義全体のsha256を保存します。定義の中身を手で書き換えると一致しなくなり、辞書は読めないものとして扱います。ファイルを直すか消すまで、定義も実行も取り消しもできません。セッションはロックを取ってファイルを書きます。30秒より古いロックは引き継がず、どのpiセッションも辞書を変えていなければ消してよいファイルをエラーに示します。
- セッションのログには、判断ごとに名前と、定義を読めた場合はそのsha256を記録します。スクリプトは記録しません。
- 辞書の説明は、次のセッションか`/reload`から、全プロジェクトで`hiraishi_request`の説明に含まれます。

## 操作の実行

エージェントは`hiraishi_request`に`run <名前>`と`args`を求めます。`args`には、定義が宣言した引数すべての値を入れ、ほかの名前は入れません。合計は4 KiBまでです（名前と値をUTF-8で数えます）。`name`の値（ブランチ名かファイル名）は英数字、`.`、`_`、`/`、`-`で、`-`、`.`、`/`で始まらず、`..`も、`.`で始まる`/`のあとの部分も含みません。`int`は符号も先頭の0もない10進の整数、`text`はNULを含まない任意の文です。

### 判断する者

監査役は、実行のたびに次のものから判断します。[あなたの指示](instructions.ja.md)、定義、エージェントが選んだ値、作業ディレクトリ、そのディレクトリでこの操作を許したことがあるか、今の時刻。会話とエージェントの理由は見ません。定義の説明とスクリプトは、あなたの言葉ではなくエージェントの書いたものとして読みます。

- `allow`：指示がその操作を求めているとき。指示にない値でも、指示と食い違わなければ含まれるとみなします。指示にない既定のブランチ、別のリモート、強制のpush、別のリポジトリは食い違います。仕切り直し（「じゃあ次の開発ね」など）より前の指示は数えません。ダイアログなしで実行し、結果に根拠の指示を引用します。引用は、実行があなたのどの言葉から来たかを後でたどるためのものです。あなたが打った文であることは確かめますが、その文がこの実行を求めているかは確かめません。
- `deny`：指示が禁じているとき。何も実行しません。
- `escalate`：あなたがダイアログで判断します。操作、値、監査役が引いた指示と迷った点が出ます。画面で見えなくなったり区別できなくなったりする文字（続けて並ぶ空白、見えない文字、結合文字）はエスケープで示し、200文字を超える値は200文字で切り、長さを添えます。`スクリプトを読む`を選ぶと、先にスクリプトの全文を読め、読み終えるとダイアログに戻ります。あなたの許可はその1回だけのもので、指示には足しません。指示・操作・場所・引数が同じなら、監査役には聞き直さず、実行のたびにあなたに確認します。聞ける画面がなければ(作業者ではつながった親の画面もなければ)拒否し、指示に含まれるか分からないと返します。
- 監査役が許可した実行の起動直前には、今の指示の集合全体を判断時のものと比べます。変わっていれば何も実行せず、理由`instructions-changed`で求め直すよう返します。今の応答の間に打った文がまだ指示として記録されていないときも同じく止め、聞けるセッションでは、その旨と、新しい方の打った文を5件まで(1件につき先頭300文字)、省略した古い件数を出す1回のダイアログでその実行を判断します。聞けないセッションでは`instructions-changed`で拒否します。サブエージェントの求めは、`user-required`で呼び出し元に戻ります。ダイアログで許可した実行は、この指示の再確認の対象外です。作業者では、親からの印も同じく実行を止めますが、文そのものは含みません。文は次の応答が始まって記録されたときに、指示の全体と一緒に届きます。すべてをすぐに止めるには`/hiraishi off`を使います。
- あなたが打った文を引用していない`allow`は、`escalate`と同じくあなたに聞きます。指示の記録が1件もなければ、監査役には聞かず、あなたが判断します。
- `auditor: false`なら、すべての実行をあなたが判断します。監査役の障害のあとは、宛先と同じく、続け方をセッションで一度だけ聞きます。
- あなたか監査役が拒否した実行（同じ定義、ディレクトリ、値）は、あなたが新しく何かを打つまで、聞かずに拒否します。打ったあとの実行は、改めて判断します。聞ける相手がいなくて拒否しただけの実行は、拒否としては覚えません。聞けるようになれば同じ実行をあなたに聞き、監査役が迷った実行を監査役に聞き直すことはしません。
- `work`のサブエージェントも、呼び出し元の作業ディレクトリでなら実行を求められます。呼び出し元の監査役が、呼び出し元の指示で判断します。あなたの判断が要るものは、子を`blocked`で終えます。子があなたに聞けないことだけを理由に拒否した実行は、呼び出し元では拒否済みになりません（呼び出し元はあなたに聞けます）。あなたか監査役が拒否した実行は、どちらでも拒否します。
- [host command](host-commands.ja.md)の子は、`{grants}`で受け取った指示で判断されます。親が新しく記録して[経路](host-commands.ja.md#親への経路)で送るたびに、全体が置き換わります。利用者の判断が要る実行は、作業者のタブではなく親の画面のダイアログで聞きます。つながった経路と親の画面がなければ「聞けなかった」として拒否します。サブエージェントが呼び出し元へ返すのとは異なります。操作を実行できるのは、起動したセッションの作業ディレクトリだけです。子のディレクトリは起動したセッションのエージェントが選んだもので、そのサンドボックスは自分のディレクトリの下にリポジトリを仕込めたためです。
- `/hiraishi off`のあとは、`/hiraishi on`か別のモードを選ぶまで実行を始めず、走っている実行も止めます。offと打ったときに判断の途中だった実行は、そのあとも始めません。セッションの上限が`off`なら、`/hiraishi on`には戻すモードがありませんが、実行は再びできるようになります。実行を止めるのはこのコマンドだけです。通信のモードが`off`で始まっただけのセッションは、操作を実行できます。操作はホストで動き、サンドボックスではなくホストの通信を使うためです。off以外へのモードの変更はサブエージェントを止めますが、サブエージェントが始めた実行は終わるまで続きます。
- あるディレクトリで初めて許すときは、監査役が、そのディレクトリでスクリプトが頼まれた以上のことをしないかも確かめます。そのディレクトリは`/hiraishi`の定義の行に「確認を通ったプロジェクト」として並び、以後そこでの実行ではこの確認を省きます。ダイアログでのあなたの許可では並びません。ディレクトリを記録できなかったときは結果にそう書き、次にそこで実行するときは、また初めてとして確かめます。

### 実行のされ方

- 実行するのは辞書の中の複製で、直前に、同じsha256のまま辞書に残っているかを確かめます。判断のあいだに取り消された定義は実行しません。`/bin/bash --noprofile --norc -c <スクリプト>`として、セッションの作業ディレクトリで動きます。作業ディレクトリは、始める直前に同じ実際のディレクトリかを確かめます。環境変数は、ホストの`HOME`、`LANG`、定義の`env`の名前、そして値です。値はどのシェルにも展開されません。
- `PATH`はホストのものから、相対の要素と、サンドボックスが書ける場所（プロジェクトの中のvirtualenvや`node_modules/.bin`、host commandの子なら起動したセッションの書き込み先）を除いたものです。スクリプトが見つけるのはホストのプログラムで、エージェントが置いたものではありません。ほかのサブエージェントが書き込みの上限を超えて許された場所や、ほかのpiのプロセスが書ける場所は分からず、残した場所にある、書ける場所のプログラムへのリンクもたどりません。除いた要素の数は結果に出て、1つも残らなければ実行を拒否します。
- どの実行にも`GIT_CONFIG_COUNT=1`、`GIT_CONFIG_KEY_0=safe.bareRepository`、`GIT_CONFIG_VALUE_0=explicit`を設定します。gitは、作業ディレクトリで自分で見つけたbareリポジトリの設定を使わず、拒否します。git 2.38以降が必要で、それより古いgitは何も言わずに無視します。`.git`ディレクトリは止めないので、gitは、サンドボックスが`.git`を書けない作業ディレクトリそのもので動かす必要があります。
- bash、Cライブラリ、動的リンカがスクリプトより先に読む名前（`BASH_*`、`BASHOPTS`、`LD_*`、`DYLD_*`、`ENV`、`SHELLOPTS`、`IFS`、`PS4`、`CDPATH`、`GLOBIGNORE`、`POSIXLY_CORRECT`、`EXECIGNORE`、`PROMPT_COMMAND`、`GCONV_PATH`、`GLIBC_TUNABLES`）と、Hiraishiが設定するgitの設定の名前（`GIT_CONFIG_COUNT`、`GIT_CONFIG_PARAMETERS`、`GIT_CONFIG_KEY_<n>`、`GIT_CONFIG_VALUE_<n>`）は、引数にも`env`にも使えません。
- プログラムがコード、設定、証明書、プロキシ、アカウントを探すのに読む名前、補助のプログラムを起動するのに読む名前、受け取ったものをログに出すのに読む名前は、引数に使えません。ホストの値を`env`で渡すことはできます。`GIT_`、`GH_`、`NPM_CONFIG_`、`LC_`で始まるすべての名前と、`XDG_CONFIG_HOME`、`XDG_CONFIG_DIRS`、`XDG_DATA_HOME`、`XDG_DATA_DIRS`、`OPENSSL_CONF`、`SSL_CERT_FILE`、`SSL_CERT_DIR`、`CURL_CA_BUNDLE`、`REQUESTS_CA_BUNDLE`、`NODE_EXTRA_CA_CERTS`、`LOCPATH`、`NLSPATH`、`TEXTDOMAINDIR`、`HOSTALIASES`、`RES_OPTIONS`、`LOCALDOMAIN`、`MALLOC_TRACE`、`TMPDIR`、`TZ`、`TZDIR`、`HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NODE_OPTIONS`、`NODE_PATH`、`PYTHONPATH`、`PYTHONSTARTUP`、`PERL5LIB`、`PERL5OPT`、`RUBYLIB`、`RUBYOPT`、`GNUPGHOME`、`EDITOR`、`VISUAL`、`PAGER`、`SSH_ASKPASS`、`PERLLIB`、`PYTHONHOME`、`PYTHONUSERBASE`、`JAVA_TOOL_OPTIONS`、`JDK_JAVA_OPTIONS`、`LUA_INIT`、`LUA_PATH`、`LUA_CPATH`、`KUBECONFIG`、`AWS_CONFIG_FILE`、`AWS_SHARED_CREDENTIALS_FILE`、`HGRCPATH`、`CURL_HOME`、`WGETRC`、`GEM_HOME`、`GEM_PATH`、`GOFLAGS`、`CARGO_HOME`、`RUSTC_WRAPPER`、`LESSOPEN`、`MANPAGER`、`BROWSER`、`NO_PROXY`、`LANGUAGE`、`GITHUB_TOKEN`、`GITHUB_ENTERPRISE_TOKEN`、`DEBUG`です。この一覧は完全にはできないので、呼んだプログラムが読む変数を引数の名前にした定義は、引き続き定義の確認で拒否します。
- 以前の版で書いた辞書が、これらの名前を使えない場所で使っていると、辞書は読めず、`/hiraishi revoke`でも読めません。その定義をファイルから手で消してください。
- スクリプトは自分のプロセスグループの先頭で、端末を持たずに動きます。端末でパスワードを聞くプログラムは、待たずに失敗します。スクリプトの終了、時間の上限、要求の取り消し、セッションの終わりのどれでも、グループに残ったものにSIGTERMを送り、出力を閉じた時点か2秒後にSIGKILLを送ります。グループを出たプロセスは止めず、それを待たずに結果を返します。結果には終了コードかスクリプトを終わらせたシグナルと、標準出力と標準エラーを合わせた末尾16 KiBを返します。このセッションが発行した経路のトークンと親から受け取ったトークンは、返す出力とエラー文の中で`[redacted]`に置き換えます。親の`/new`・`/fork`・`/resume`・`/reload`より前に発行したトークンは、このセッションの伏せ字の対象外で、もう使えません。出力は伏せ字の前に末尾16 KiBへ切るため、その切り口でトークンの途中から始まる断片も対象外です。それ以外のスクリプトの出力は伏せません。
- セッションのログには、実行ごとに、判断した者、結果、sha256、引用した指示、終わり方（終了コードかシグナル）を記録します。値と出力は記録しません。

## 例

次の定義は、上の確認の規則を満たします。スクリプトは全体を載せています。エージェントはこのページを読めないので、使いたいスクリプトをメッセージに貼り、その名前で定義するよう頼んでください。どれも、いつもどおり監査役かあなたが認めてから辞書に入ります。エージェントがスクリプトを書き換えていないかは、このページと見比べてください。あなたに確認があるときはダイアログの`スクリプトを読む`で、監査役が単独で認めたときは`~/.pi/agent/hiraishi/operations.json`で見られます。

gitのスクリプトは、どれも同じ行で始まります。`set -euo pipefail`は最初のエラーで止めます。`g`は、gitをフック、`core.fsmonitor`、ページャを無効にし、`safe.bareRepository=explicit`を付けて呼び、作業ディレクトリの下に入れ子になったリポジトリには入りません。入れ子のリポジトリの設定は、サンドボックスが書けたものだからです。あなたが使っているフックも動きません。`pre-commit`のチェック、`commit-msg`のフック、git-lfsがファイルを送る`pre-push`のフックも同じです。

これらのスクリプトは、`main`と`master`を共有のブランチとして扱います。`git-publish`はこの2つを拒否し、`git-push`はこのどちらかを名前に持つupstreamを拒否します。この2つは慣習の名前で、1つのプロジェクトに固有の値ではありません。共有のブランチの名前が違う場合は、スクリプトの中を書き換えてください。upstreamが共有のブランチになっているブランチは、どちらのスクリプトでもpushできません。`git branch --unset-upstream`でupstreamを外してから、publishしてください。

環境に要る変数は、定義するときに`env`に足すようエージェントに頼んでください。SSHエージェントなら`SSH_AUTH_SOCK`、GPGでコミットに署名するなら`GNUPGHOME`です。定義は置き換えられないので、あとから`env`を変えるには、取り消してから定義し直します。実行には端末がないので、端末でパスフレーズを聞く鍵では署名できません。どの例も、リモートとディレクトリを引数に取りません。リモートはサンドボックスが書けないリポジトリの設定から取り、gitは作業ディレクトリで動きます。

### git-status

ブランチと、変わったファイルを表示します。変わったサブモジュールや入れ子のリポジトリは表示しません。引数はありません。

```sh
set -euo pipefail
g() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c safe.bareRepository=explicit \
    -c diff.ignoreSubmodules=all -c submodule.recurse=false -c fetch.recurseSubmodules=false \
    -c push.recurseSubmodules=no --no-pager "$@"
}
g status --short --branch
```

### git-commit

作業ディレクトリの変更をすべてステージし、メッセージを付けてコミットします。`MESSAGE`は`text`です。ステージした結果に入れ子のリポジトリかサブモジュールがあれば、新しいものでも既存のものでも、何もコミットせず、ステージも戻します。そのため、サブモジュールのあるリポジトリでは使えません。

```sh
set -euo pipefail
g() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c safe.bareRepository=explicit \
    -c diff.ignoreSubmodules=all -c submodule.recurse=false -c fetch.recurseSubmodules=false \
    -c push.recurseSubmodules=no --no-pager "$@"
}
g add --all -- .
staged=$(g ls-files --stage -- ':/')
if grep -q '^160000' <<<"$staged"; then
  g reset --quiet
  echo 'Refusing to commit a nested repository or a submodule.' >&2
  exit 1
fi
g commit --quiet --message="$MESSAGE"
g log -1 --format='%h %s'
```

### git-switch

既存のローカルのブランチに切り替えます。同じ名前のリモートのブランチから新しく作ることはしません。`BRANCH`は`name`です。`name`は`-`で始められないので、gitがオプションとして読むことはありません。

```sh
set -euo pipefail
g() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c safe.bareRepository=explicit \
    -c diff.ignoreSubmodules=all -c submodule.recurse=false -c fetch.recurseSubmodules=false \
    -c push.recurseSubmodules=no --no-pager "$@"
}
g switch --quiet --no-guess "$BRANCH"
g branch --show-current
```

### git-switch-new

ブランチを作って切り替えます。`BRANCH`は`name`です。

```sh
set -euo pipefail
g() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c safe.bareRepository=explicit \
    -c diff.ignoreSubmodules=all -c submodule.recurse=false -c fetch.recurseSubmodules=false \
    -c push.recurseSubmodules=no --no-pager "$@"
}
g switch --quiet --create "$BRANCH"
g branch --show-current
```

### git-fetch

今のブランチのリモートから取得します。ブランチにリモートがなければ、`main`か`master`のリモートを使います。リモートで消えたブランチのリモート追跡ブランチも消します。引数はありません。

```sh
set -euo pipefail
g() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c safe.bareRepository=explicit \
    -c diff.ignoreSubmodules=all -c submodule.recurse=false -c fetch.recurseSubmodules=false \
    -c push.recurseSubmodules=no --no-pager "$@"
}
ref=$(g symbolic-ref --quiet HEAD) || ref=refs/heads/main
branch=${ref#refs/heads/}
remote=$(g config --get "branch.$branch.remote" || g config --get branch.main.remote ||
  g config --get branch.master.remote) || { echo 'No remote is configured.' >&2; exit 1; }
g fetch --prune --quiet -- "$remote"
g status --short --branch --untracked-files=no | sed -n 1p
```

### git-publish

まだupstreamのないブランチをpushし、それをupstreamにします。送り先は`remote.pushDefault`か、`main`か`master`のリモートで、ブランチ自身の名前で送ります。`main`、`master`、すでにupstreamのあるブランチは拒否します。リモートに同じ名前のブランチがあり、fast-forwardになるなら、それを更新します。引数はありません。

```sh
set -euo pipefail
g() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c safe.bareRepository=explicit \
    -c diff.ignoreSubmodules=all -c submodule.recurse=false -c fetch.recurseSubmodules=false \
    -c push.recurseSubmodules=no --no-pager "$@"
}
ref=$(g symbolic-ref --quiet HEAD) || { echo 'Not on a branch.' >&2; exit 1; }
branch=${ref#refs/heads/}
case "$branch" in main|master) echo "Refusing to publish $branch." >&2; exit 1 ;; esac
if g config --get "branch.$branch.remote" >/dev/null; then
  echo "$branch already has an upstream; use git-push." >&2
  exit 1
fi
remote=$(g config --get remote.pushDefault || g config --get branch.main.remote ||
  g config --get branch.master.remote) || { echo 'No remote is configured.' >&2; exit 1; }
g push --porcelain --set-upstream -- "$remote" "HEAD:refs/heads/$branch"
```

### git-push

今のブランチをupstreamにpushします。upstreamが`main`か`master`なら拒否します。強制pushはしません。引数はありません。

```sh
set -euo pipefail
g() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c safe.bareRepository=explicit \
    -c diff.ignoreSubmodules=all -c submodule.recurse=false -c fetch.recurseSubmodules=false \
    -c push.recurseSubmodules=no --no-pager "$@"
}
ref=$(g symbolic-ref --quiet HEAD) || { echo 'Not on a branch.' >&2; exit 1; }
branch=${ref#refs/heads/}
remote=$(g config --get "branch.$branch.remote") || { echo "$branch has no upstream; use git-publish." >&2; exit 1; }
merge=$(g config --get "branch.$branch.merge") || { echo "$branch has no upstream branch." >&2; exit 1; }
case "$merge" in refs/heads/main|refs/heads/master) echo "Refusing to push to $merge. Run git branch --unset-upstream, then git-publish." >&2; exit 1 ;; esac
g push --porcelain -- "$remote" "HEAD:$merge"
```

### gh-pr-view

今のブランチのプルリクエストの状態、レビューの判定、チェックごとの結果を、短いJSONで表示します。引数はありません。`gh`はgitのリモートを自分でgitを呼んで読み、その呼び出しには`g`の設定が付きません（Hiraishiの`safe.bareRepository`は効きます）。`gh`の定義は読むだけのコマンドにしてください。`gh`は自分のログインを使います。ログインに`GH_TOKEN`を使うならそれを、Linuxでシステムのキーリングにログインを保存しているなら`DBUS_SESSION_BUS_ADDRESS`を`env`に足してください。エージェントが見るのは出力の最後の16 KiBです。

```sh
set -euo pipefail
gh pr view --json number,title,state,url,reviewDecision,statusCheckRollup --jq '{number, title, state, url,
  reviewDecision, checks: [.statusCheckRollup[] | {name: (.name // .context),
  result: ([.conclusion, .status, .state] | map(select(. != null and . != "")) | first)}]}'
```

## 手元で試す

流れ全体を、一時ディレクトリのリモートで試す手順です。pushはマシンの外に出ません。辞書は全プロジェクトで共有なので、同じ名前の定義がすでにあれば、ここでは別の名前を使ってください。操作を実行できる版のHiraishiを、[README](../README.ja.md#インストール)のとおりにインストールしてから始めます。

1. 普段の作業とは別の場所に、ローカルのリモートを持つ試し用のリポジトリを作ります。

   ```sh
   try=$(mktemp -d) && echo "$try"
   git init --bare "$try/remote.git"
   git init -b main "$try/work" && cd "$try/work"
   git commit --allow-empty -m init
   git remote add origin "$try/remote.git"
   git push -u origin main
   ```

   表示されたパスを控えておきます。以降の手順では`$try`と書きます。別の端末では、先に`try`にそのパスを入れてください。

2. `$try/work`で`pi`を起動します。[例](#例)から`git-status`、`git-switch-new`、`git-commit`、`git-publish`、`git-push`のスクリプトを1つのメッセージに貼り、それぞれの名前で定義するよう頼みます。メッセージは最初の4 KiBまで記録され、この5つは収まります。それより多いときはメッセージを分けてください。監査役が定義ごとに確かめ、あなたに聞くこともあります。`/hiraishi`に5つとも並ぶことを確かめます。
3. `fix-1 というブランチを作って、README に1行足してコミットして publish して`と打ちます。エージェントは`git-switch-new`を実行し、サンドボックスの中でファイルを直し、`git-commit`と`git-publish`を実行します。ふつうはどれもあなたに聞かずに動き、結果にあなたの文を引用します。ディレクトリでの初めての実行には追加の確かめがあり、あなたに聞くこともあります。`git -C "$try/remote.git" log --oneline fix-1`でコミットが見えます。
4. `README にもう1行足してコミットして。push はしないで`と打ちます。コミットは聞かずに動きます。ここでエージェントがpushを求めても、あなたの言葉が止めているので監査役が拒否します。
5. `/hiraishi off`と打ってからpushを頼みます。すべて止めたことを理由に、すぐ拒否されます。`/hiraishi on`と打ちます。拒否したpushがひとりでに動くことはないので、もう一度頼んでください。
6. `work`のサブエージェントに、READMEに1行足してコミットし、pushさせるよう、エージェントに頼みます。実行はあなたの指示で判断され、指示がpushを求めていれば動き、あなたの判断が要る場合はサブエージェントが`blocked`で終わります。
7. `/hiraishi revoke git-status`のように、5つの名前それぞれで定義を取り消します。取り消すと全プロジェクトから消えます。最後に、`try`を設定したシェルで`rm -rf "$try"`を実行し、試し用のディレクトリを消してください。

セッションのログには、実行ごとに`kind`が`run`の`hiraishi-record`の項目があります。判断した者、結果、sha256、引用した指示、終わり方を記録し、値と出力は記録しません。
