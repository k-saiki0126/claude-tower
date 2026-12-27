export type TowerSession = {
  id: string
  /** 送り先にできるセッションの、Claude Desktop のセッションID。切断・停止中は null */
  hostId: string | null
  /** セッションを切り替えるときに開く ID。停止中のセッションも開ける。切断は null */
  openId: string | null
  label: string
  place: string
  status: string
  isInferred: boolean
  isUnread: boolean
  /** いまの状態になった時刻 */
  since: number
  /** 要対応のまま待たせている時間(「12 分」)。1 分未満と、要対応でないときは null */
  waited: string | null
  /** 作業中に、直前に呼んだツール */
  activity: string | null
  lastPrompt: string | null
  lastReport: string | null
  question: string | null
  replies: string[]
  /** 承認待ちの直前に呼んだツールと、その対象 */
  approval: string | null
  error: string | null
}

/** 「まとめて頼む」から作った案: ユーザーへの回答と、送信先ごとの文面 */
export type TowerProposal = {
  answer: string | null
  /** 条件付きの指示など、実行していないことの説明 */
  note: string | null
  deliveries: { sessionId: string; to: string; message: string }[]
}

/** 「まとめて頼む」の進み具合。案は、確認(proposed → sent)されるまで送らない */
export type TowerOrder =
  | { kind: 'none' }
  | { kind: 'thinking'; text: string }
  | { kind: 'proposed'; text: string; proposal: TowerProposal }
  | { kind: 'sent'; text: string; results: { to: string; message: string; outcome: string }[] }
  | { kind: 'failed'; text: string; reason: string }

/**
 * 各セッションの mod が、自分のセッションについて共有の保存先に書く記録。
 * 書くのはそのセッションだけ。パネルは全セッションの記録を読んで一覧にする
 */
export type SessionRecord = {
  id: string
  /** Claude Desktop のセッションID。セッションの切り替えに使う */
  hostId: string | null
  title: string | null
  /** 作業フォルダの名前 */
  project: string
  status: 'IDLE' | 'RUNNING' | 'WAITING_APPROVAL' | 'WAITING_INPUT' | 'COMPLETED' | 'ERROR'
  /** 回答待ちが、応答の文末からの推定か */
  isInferred: boolean
  /** 始まったターンの応答がまだ終わっていないか */
  isTurnOpen: boolean
  /** Claude が動いているか(ターンの最中か、裏のエージェントが動いている)。応答が終わっても、手が空くまでは真。古い版の記録には無い */
  isBusy?: boolean
  lastPrompt: string | null
  lastReport: string | null
  question: string | null
  /** ターンの終わりに出す「次の一手」の質問と返事の候補。応答が終わるまでは出さない */
  suggestion: { ask: string; replies: string[] } | null
  error: string | null
  /** 応答が終わった時刻。確認済みにした時刻より新しければ未読(自分のセッションは、いつも確認済み) */
  completedAt: number | null
  /** いまの状態になった時刻 */
  since: number
  /** このターンで直前に呼んだツール。承認待ちのときは、その許可を待っている見込みが高い */
  tool: { name: string; detail: string | null } | null
  /** 生存の印。最後に記録を書いた時刻 */
  seenAt: number
  /** プロセスが止まった時刻。動いているあいだは null。古い版の記録には無い */
  endedAt?: number | null
}

/** セッションで起きたこと。record.ts の apply が記録に反映する */
export type SessionEvent =
  /** attached は、貼られたものの種類(image / audio / document)。中身は受け取らない */
  | { kind: 'prompt'; text: string; attached?: readonly string[] }
  | { kind: 'busy' }
  | { kind: 'waiting'; waitingFor: string }
  | { kind: 'idle' }
  | { kind: 'ask'; question: string | null }
  | { kind: 'tool'; name: string; detail: string | null }
  | { kind: 'suggest'; ask: string; replies: string[] }
  | { kind: 'complete'; reason: 'answer' | 'aborted' | 'refusal' | 'error'; text: string }
  | { kind: 'beat' }
  /** セッションのプロセスが止まった(Claude Desktop は、手の空いたセッションのプロセスを止める) */
  | { kind: 'end' }

export type TowerView =
  | { kind: 'loading' }
  | { kind: 'ok'; sessions: TowerSession[] }

/** 手で開閉したカードだけを覚える。触っていないカードは、要対応なら開き、それ以外は閉じる */
export type TowerFolds = Record<string, boolean>

declare module 'claude-code' {
  interface PluginState {
    'tower-pane': {
      view: Shaped<TowerView>
      order: Shaped<TowerOrder>
      folds: Shaped<TowerFolds>
      notice: Shaped<string>
      /** 入力欄ごとの送信回数。送信のたびに欄を作り直して空にするために使う */
      sends: Shaped<Record<string, number>>
      /** セッションごとの、答え終えた質問(質問文と候補をつないだもの)。同じ質問の枠を出さないために使う */
      answered: Shaped<Record<string, string>>
      /** 手で閉じた帯の中身の印(bandKey)。同じ中身のあいだは帯を出さない */
      dismissed: Shaped<string>
      /** 応答の全文を開いているセッション。開いていなければ冒頭だけを出す */
      full: Shaped<Record<string, boolean>>
    }
  }
}
