# Claude Tower

> A panel for Claude Code that lists every open session in one place — which ones are waiting for approval, waiting for an answer, failed, or finished — and lets you reply to them from there. It is a single mod (`tower-pane`), with no background app and no settings hooks. **The interface is in Japanese.** Unofficial; not affiliated with or endorsed by Anthropic.
>
> Install: `/plugin install tower-pane --marketplace k-saiki0126/claude-tower`

公式 Claude Desktop(コードタブ)で動かしている複数の Claude Code セッションを、1 か所で見て、指示を出すためのパネル。Claude の mod(`mods/tower-pane`)1 つでできている。常駐アプリやフックの設定は無い。

- どのセッションが承認待ち・回答待ち・エラー・完了かが、優先順に並ぶ
- カードのアイコンを押すと、Claude Desktop がそのセッションに切り替わる
- カードから、そのセッションに返事や追加の指示を送れる
- 「全体の状況を教えて」「請求の修正に、方針 A で進めるよう伝えて」のように書くと、宛先と文面の下書きができる。確認してから送られる

<img src="docs/screenshot.png" alt="Claude Tower のパネル" width="480">

上の画像は、サンプルの内容で画面を再現したもの(実際の画面写真ではない。元は `docs/screenshot.html`)。

## 仕組み

```
各セッションの中の mod ──自分の状態を書く──▶ 共有の保存先($.store)
                                              │
パネル(どのセッションでも同じもの)◀──読む──┘
   │
   └─ 送信($.session.send)──▶ 相手のセッション
```

- 状態は、各セッションの中で動く mod が、自分のセッションの分だけ書く。
- 「まとめて頼む」は、パネルを開いているセッションの mod がモデルを 1 回呼んで下書きを作る。

## 入れ方

Claude Code の mod(プラグイン)として入れる。Claude Code 2.1.358 で確かめている。

ターミナルのセッションの入力欄で:

```
/plugin install tower-pane --marketplace k-saiki0126/claude-tower
```

シェルから:

```
claude plugin install tower-pane --marketplace k-saiki0126/claude-tower
```

Claude Desktop では、入力欄の横の「+」→ プラグイン → マーケットプレイスを追加(`k-saiki0126/claude-tower`)→ プラグインを追加。

入れたあとに開いたセッションから読み込まれる。パネルは `/tower-pane` で開く。一覧に出るのは、この mod を読み込んでいるセッションだけ。

取り除くときは `/plugin uninstall tower-pane`。

## 知っておくこと

- **非公式。** Anthropic が作ったものでも、認めたものでもない。
- 画面は日本語だけ。
- 確かめたのは Windows の Claude Desktop だけ。セッションの切り替えは macOS と Linux でも動くように書いてあるが、実機では確かめていない。
- 各セッションの最後の指示と応答の一部を、手元の保存先(`~/.claude/plugins/store`)に置く。外には送らない。「まとめて頼む」を使ったときだけ、一覧の要点をモデルに渡す。詳しくは [安全のための決まり](docs/security.md)。
- mod の仕組みは新しく、Claude Code の更新で動かなくなることがある。

## 開発

```
claude plugin test mods/tower-pane
claude plugin validate mods/tower-pane
```

手元の変更を試すときは `claude --plugin-dir mods/tower-pane`。

## 文書

- [使い方](docs/user-guide.md)
- [安全のための決まり](docs/security.md)
- [できないこと](docs/limitations.md)
- [検証結果](docs/test-results.md)

## ライセンス

[MIT](LICENSE)
