# richdiff

md / html の文書の変更内容を、タグを含まない見た目のままブラウザで表示する CLI、
および各エージェントから呼び出すための設定一式である。

差分エンジンには live-web-diff-tool を用いる（本ディレクトリの `web/index.html` が
その複製にあたる）。

## 何を解決するか

- **記法に埋もれずに読める。** md や html の差分をそのまま読むと、タグや記号と本文が
  混ざり、どこが変わったのかを追いにくい。richdiff はレンダリングした見た目のまま、
  変更箇所だけを色で示す。
- **文書全体を俯瞰できる。** エージェントとのやり取りの中では、変更は編集した箇所の
  断片としてしか提示されない。修正を何度か重ねた未コミットのファイルについて、
  「積み上がった結果、いま全体としてどうなっているか」を確かめる手段がない。
  richdiff は文書全体を一度に提示するため、変更をまとめて確認できる。

主たる対象は文書であり、コードの差分は git で読めるため狙いとしていない。ただし
md / html 以外の拡張子を与えた場合も、テキスト表示として開く。

## 動作要件

- Node.js **22 以上を推奨**する。実装は Node 18 で動作する API のみを使用しているが、
  18 および 20 はサポートが終了しているため、要求バージョンは 22 とする。
  18 未満の環境では、起動時に 1 行のエラーメッセージを出力して終了する
  （スタックトレースは出力しない）。
- 追加の npm パッケージは不要である。`node_modules` は生成しない。

## インストール（Claude Code）

環境を問わず、**ターミナルから次の 2 コマンド**で導入する。

```
claude plugin marketplace add iret-m-kitagawa/live-web-diff-tool
claude plugin install richdiff@live-web-diff-tool --scope user
```

1 行目でカタログを登録し、2 行目でインストールする。本リポジトリは公開されているため、
認証および事前の配布物を必要としない。

### どこまで影響するか

`--scope` で影響範囲を指定する。省略した場合は `user` となる。

| 指定 | 影響範囲 | 設定の保存先 |
|---|---|---|
| `--scope user` | そのユーザーの全プロジェクト | `~/.claude/plugins/` |
| `--scope project` | そのリポジトリを利用する全員 | `<repo>/.claude/settings.json` |
| `--scope local` | そのユーザーの、そのリポジトリのみ | `<repo>/.claude/settings.local.json` |

richdiff は特定のリポジトリに依存しないため、**通常は `user` を指定する。**
これにより、どのプロジェクトで作業していても利用できる。

カタログの登録も、既定ではユーザー単位である。

### インストール後

シェルから導入した場合、**実行中のセッションには反映されない。**

反映させるには、次を実行する。

| 環境 | 実行するもの |
|---|---|
| VS Code / Cursor の拡張 | `/reload-skills` |
| ターミナルの CLI | `/reload-plugins` |

**ウィンドウの再読み込み（Developer: Reload Window）では反映されないことがある。**
上記のコマンドか、新しいセッションを開くこと。

反映されたかどうかは、スキルの一覧に `richdiff:richdiff` が現れるかで判断できる。

有効になったのち、利用者が「diff を見せて」等の依頼を行った際に `richdiff` スキルが使用される。

### セッション内から導入する場合

ターミナルで `claude` を対話的に起動している場合に限り、`/plugin` で対話パネルを開き、
インストール内容やコンテキスト消費量を確認しながら導入することもできる。

ただし **VS Code / Cursor の拡張の中では `/plugin` は使用できない**
（`/plugin isn't available in this environment.` と表示される）。環境によって手順を
変えたくない場合は、前述のシェル版を用いること。

### 管理

| コマンド | 内容 |
|---|---|
| `claude plugin list` | インストール済みプラグインの一覧 |
| `claude plugin update richdiff@live-web-diff-tool` | 最新版に更新（適用には `/reload-skills` が必要） |
| `claude plugin disable richdiff@live-web-diff-tool` | 一時的に無効化（アンインストールはしない） |
| `claude plugin uninstall richdiff@live-web-diff-tool` | アンインストール |
| `claude plugin marketplace update live-web-diff-tool` | カタログを最新化 |

### 更新する

```
claude plugin update richdiff@live-web-diff-tool
```

**プラグイン名の指定は必須である**（省略すると `missing required argument 'plugin'` となる）。
すでに最新の場合は「already at the latest version」と表示されるだけなので、
繰り返し実行しても差し支えない。再インストールは不要である。

**更新の適用にも再読み込みが必要である。** 実行すると
`Restart to apply changes.` と表示される。「インストール後」と同じ手順を実行すること。
現在の版は `claude plugin list` で確認できる。

カタログの更新は通常不要である。`claude plugin update` はリポジトリの取得を含むため、
カタログを登録した時点より新しい版も取得できる。最新版が反映されない場合に限り、
カタログを明示的に更新してから再度実行する。

```
claude plugin marketplace update live-web-diff-tool
```

**本マーケットプレイスの自動更新は、既定で無効である。** 自動更新が既定で有効なのは
公式のマーケットプレイスのみであり、それ以外は各利用者が明示的に有効化する必要がある。
有効化は `/plugin` の **Marketplaces** タブからのみ行えるため、`/plugin` を開けない
環境では上記の手動更新となる。

## Cursor のエージェントを使用する場合

Cursor には Claude Code のようなプラグイン機構がない。そのため、**ファイルの取得と
配置を手動で行う必要がある。** 手順は以下のとおりである。

### 1. リポジトリを取得する

任意の場所に clone する。

```
git clone https://github.com/iret-m-kitagawa/live-web-diff-tool.git ~/tools/live-web-diff-tool
```

### 2. ルールファイルを設置する

`plugin/skills/richdiff/cursor-rule.mdc` を、適用したい範囲に応じて次のいずれかの方法で設置する。

| 適用範囲 | 方法 |
|---|---|
| そのリポジトリのみ | 対象リポジトリの `.cursor/rules/richdiff.mdc` として複製する |
| その Cursor 環境の全プロジェクト | Settings の **Customize → Rules** に本文を貼り付ける。ユーザールールをファイルとして配置する方法は用意されていない |
| チーム全体 | ダッシュボードの Team Rules に登録する（Team / Enterprise プランが前提） |

### 3. コマンドのパスを書き換える

設置したルールの中の `<展開先>` を、手順 1 で clone した実際のパスに置き換える。

```
<展開先>/bin/richdiff.mjs
  ↓
~/tools/live-web-diff-tool/plugin/skills/richdiff/bin/richdiff.mjs
```

Claude Code では `${CLAUDE_SKILL_DIR}` がインストール先を解決するが、Cursor には
これに相当する仕組みがない。**絶対パスを記述する必要がある。**

### 4. 使えることを確認する

Cursor のエージェントに対し、変更のある文書について「diff を見せて」と依頼する。
ブラウザが開けば設置は完了である。

### 更新するとき

手順 1 で clone したディレクトリで `git pull` を実行する。`cursor-rule.mdc` の内容が
変わった場合は、手順 2 と 3 をやり直す。

### 適用のされ方

`.mdc` の frontmatter の組み合わせによって、ルールが読み込まれる条件が決まる。

| frontmatter | 適用条件 |
|---|---|
| `alwaysApply: true` | 常に適用 |
| `description` あり・`globs` なし | 内容に応じてエージェントが判断 |
| `globs` あり | 該当するファイルが文脈に含まれたとき |
| いずれも無し | `@` による明示指定時のみ |

`cursor-rule.mdc` は `description` のみを指定している。差分の提示を求められた場合にのみ
読み込ませたいためであり、常時適用は意図していない。

参照: [cursor.com/docs/context/rules](https://cursor.com/docs/context/rules)

## CLI を直接使用する場合

エージェントを介さず、コマンドとして実行することもできる。

```
node <展開先>/bin/richdiff.mjs --help
```

`<展開先>` は `skills/richdiff` の配置先を指す（例: `~/.claude/skills/richdiff`）。
主な呼び出し方は以下のとおりである。

```
node <展開先>/bin/richdiff.mjs --git
node <展開先>/bin/richdiff.mjs --pair before.md after.md
node <展開先>/bin/richdiff.mjs --proposed docs/spec.md=/tmp/spec.new.md --no-open
```

`--pair` は繰り返し指定でき、指定した順にすべて表示する。`--manifest <json>` には
`[{ "label": "表示名", "beforeFile": "変更前", "afterFile": "変更後" }]` の形の配列を渡す。
パスは実行したフォルダから指定し、`beforeFile` を省くと新規のファイルになる。

前後が同じファイルは表示せず、名前を標準エラーに出す。HEAD から変わっていないファイルも
同じであり、コミット済みの変更を見るには `--git --rev <ref>` を使う。

## パス・表示の扱いと制限

### `--git` のパス

- パスは実行したフォルダから指定する（絶対パスも可）。フォルダを指定すると、その中の
  変更ファイル全部となる。省略するとリポジトリ全体となる。表示名はリポジトリの根からの
  相対パスである。
- 名前の変更は追跡し、「旧パス → 新パス」として表示する。新旧どちらの名前を指定してもよい。
  `git mv` を使わずに名前を変え、新しいファイルを `git add` していない場合は、git から
  追えないため削除と新規になる。
- コミットがまだ無いリポジトリでは、すべて新規として表示する。
- 存在しないパス、コミットを指さない `--rev`、読めないファイルは、エラーを 1 行出して終了する。

### 表示しないもの・比べないもの

- 画像・PDF・圧縮ファイルなどのバイナリ、サブモジュール（中のパスはそのフォルダで実行する）、
  変更前が Git LFS のポインタであるファイルは表示せず、名前を標準エラーに出す。
- シンボリックリンクは、リンク先の名前を文字として比べる。
- 文字コードは BOM（UTF-8 / UTF-16）、UTF-8、ISO-2022-JP、Shift_JIS、EUC-JP を判定し、
  文字として比べる。判定できないバイトは U+FFFD に置き換えるため、その部分の違いは
  見えないことがある。
- 改行コード（CRLF と LF）の違いと BOM の有無は差分にしない。
- `--git` では、sparse-checkout で作業ツリーに無いファイルは表示しない。
  assume-unchanged のファイルはパスを指定したときだけ比べる。
- `.gitattributes` の独自の clean / smudge フィルタは適用しない。変更前は git に保存された
  内容、変更後は作業ツリーの内容である。

### 相対パスの画像・CSS・フォント

- 文書の場所を基準に読み込む。読み込める範囲は、文書がリポジトリの中ならそのリポジトリ、
  外なら文書のフォルダである。`--pair` と `--manifest` では、変更後の側に無いものを変更前の
  ファイルの場所からも探す。`--git` では、作業ツリーから消えたファイルを `--rev` の版から取る。
- 読み込むのは画像、CSS、フォント（woff2 / woff / ttf / otf）だけである。
- 別ファイルの JavaScript は既定では読み込まない。他人が作った文書に、リポジトリの中の
  スクリプト（鍵を書いた設定ファイルなど）を読んで外へ送られることを防ぐためである。
  それが描く部分は表示されず、該当する文書の名前が標準エラーに出る。信頼できる文書なら
  `--scripts` を付けると読み込む。HTML の中に直接書かれたスクリプトは、これまでどおり動く。
- **変更前と変更後は同じアドレスを共有する。** 同じ名前のまま差し替えた画像は、両側とも
  現在の版が表示される。画像の差し替えはこの画面では確認できない。
- `/` で始まるパス、`.` で始まる名前を含むパス（`.github/` の下の文書の画像を含む）、
  リポジトリの外を指すリンクは読み込まない。名前を変えた文書の変更前の画像も、
  新しい場所を基準に探す。

### サーバ

- ブラウザで開いている間はページが定期的に生存を知らせる。要求が 30 分途絶えると終了する
  （`--server-timeout` で変更できる。端末がスリープしていた時間は数えない）。
- `127.0.0.1` でのみ待ち受ける。`--port` の番号が使用中ならエラーで終了する。

## バージョンの確認

```
node <展開先>/bin/richdiff.mjs --version
```

**動作に関わる変更を加えた場合は、必ず版数を上げること。** 利用者に配られるのは
版数の更新を伴うものだけであり、実装を直しても `version` を据え置くと、
`claude plugin update` は「すでに最新」と判断して古い版のまま残る。

版数は `plugin.json` の `version` だけを直し、`node plugin/build.mjs` を実行する。
build.mjs が `bin/richdiff.mjs` の `VERSION` 定数へ書き込む（定数は手で直さない）。
リリース時は次のコマンドで整合を確認する。

```
claude plugin validate plugin                 # plugin.json の検証
claude plugin validate .                      # marketplace.json の検証
claude plugin tag plugin                      # 版数の一致を確認して git タグを作成
```

`node plugin/build.mjs` は、リポジトリ直下の `index.html` を `web/index.html` へ複製する処理も
併せて行う。
