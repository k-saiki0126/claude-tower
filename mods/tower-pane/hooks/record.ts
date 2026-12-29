// セッションの状態遷移。副作用を持たない。次の決まりを守る:
// - 応答の完了は「タスク全体の完了」ではない
// - 質問で終わった応答からの回答待ちは推定なので、isInferred を付ける
// 状態を変える判断はここに集める。register.tsx は出来事を渡して、結果を保存するだけにする

import type { SessionEvent, SessionRecord, TowerSession } from '../types'
import type { Words } from './words'

/** 生存の印がこれより古いセッションは、切断として出す */
export const STALE_MS = 5 * 60_000
/** 生存の印がこれより古いセッションの記録は、一覧から消す */
export const FORGET_MS = 12 * 60 * 60_000

const cut = (s: string, max: number): string => {
  const chars = [...s]

  return chars.length > max ? `${chars.slice(0, max).join('')}…` : s
}

/** 最後の発言が質問で終わっているか。推定 */
export function trailingQuestion(text: string): string | null {
  const lines = text
    .split('\n')
    .map(l => l.trim())
    .filter(l => l !== '')
  for (const line of lines.slice(-2).reverse()) {
    const plain = line.replace(/[*_`)） 」]+$/u, '')
    if (plain.endsWith('?') || plain.endsWith('？') || plain.endsWith('か。')) {
      return cut(line.replace(/^[#\-*> ]+/u, ''), 300)
    }
  }

  return null
}

const WAITING: Record<string, SessionRecord['status']> = {
  'permission prompt': 'WAITING_APPROVAL',
  'sandbox request': 'WAITING_APPROVAL',
  'worker request': 'WAITING_APPROVAL',
  'input needed': 'WAITING_INPUT',
  'dialog open': 'WAITING_INPUT',
  'goal proposal': 'WAITING_INPUT',
}

export function newRecord(id: string, at: number): SessionRecord {
  return {
    id,
    hostId: null,
    title: null,
    project: '',
    status: 'IDLE',
    isInferred: false,
    isTurnOpen: false,
    isBusy: false,
    lastPrompt: null,
    lastReport: null,
    question: null,
    suggestion: null,
    error: null,
    completedAt: null,
    since: at,
    tool: null,
    seenAt: at,
    endedAt: null,
  }
}

/** 出来事を 1 つ適用した、新しい記録を返す */
export function apply(r: SessionRecord, ev: SessionEvent, at: number, w: Words): SessionRecord {
  const after = step(r, ev, at, w)
  // 待たせている時間は、状態が変わった時から数える。応答が終わるたびに数え直す
  const isNew = after.status !== r.status || after.completedAt !== r.completedAt

  return isNew ? { ...after, since: at } : after
}

function step(r: SessionRecord, ev: SessionEvent, at: number, w: Words): SessionRecord {
  const next: SessionRecord = { ...r, seenAt: at }
  switch (ev.kind) {
    case 'prompt':
      return {
        ...next,
        status: 'RUNNING',
        isInferred: false,
        isTurnOpen: true,
        isBusy: true,
        // 貼られた画像などは中身を持たず、貼ったことだけを添える。文も添付も無ければ出さない
        lastPrompt: promptLine(ev.text, ev.attached ?? [], w),
        // 前の応答は、新しい指示への返事ではない。並べて出すと取り違えるので消す
        lastReport: null,
        question: null,
        suggestion: null,
        error: null,
        tool: null,
      }
    case 'busy':
      // 待ちからの再開や、指示なしで始まった作業。終わったターンの質問と候補はもう古い
      return r.status === 'RUNNING'
        ? { ...next, isBusy: true }
        : { ...next, status: 'RUNNING', isInferred: false, isTurnOpen: true, isBusy: true, question: null, suggestion: null }
    case 'tool': {
      const name = toolName(ev.name)

      // 裏方の道具は記録しない。その前に呼んだツールを残す
      return name === null
        ? next
        : { ...next, tool: { name: cut(name, 80), detail: ev.detail === null ? null : cut(ev.detail, 200) } }
    }
    case 'waiting':
      return { ...next, status: WAITING[ev.waitingFor] ?? 'WAITING_INPUT', isInferred: false }
    case 'ask':
      return { ...next, question: ev.question === null ? null : cut(ev.question, 300) }
    case 'suggest':
      return {
        ...next,
        suggestion: { ask: cut(ev.ask, 300), replies: ev.replies.slice(0, 3).map(l => cut(l, 40)) },
      }
    case 'complete': {
      const closed = { ...next, isTurnOpen: false, tool: null }
      if (ev.reason === 'error') {
        return {
          ...closed,
          status: 'ERROR',
          error: ev.text.trim() === '' ? w.defaultError : cut(ev.text, 600),
          completedAt: at,
        }
      }
      // 止められたターンは応答ではない
      if (ev.reason === 'aborted') return { ...closed, status: 'IDLE', question: null }
      const done = { ...closed, lastReport: cut(ev.text, 6000), completedAt: at }
      // 質問を明示して終わったときは、応答の文末から推定するまでもなく回答待ち
      if (r.suggestion !== null) return { ...done, status: 'WAITING_INPUT', question: r.suggestion.ask }
      const asked = trailingQuestion(ev.text)

      return asked === null
        ? { ...done, status: 'COMPLETED', question: null }
        : { ...done, status: 'WAITING_INPUT', isInferred: true, question: asked }
    }
    case 'idle':
      // 応答の完了を経ずに手が空いた(止められた、裏の作業だけが終わった)ときだけ待機に戻す
      // 応答が終わったあとも動いていた裏のエージェントは、ここで止まった
      return r.isTurnOpen
        ? { ...next, status: 'IDLE', isTurnOpen: false, isBusy: false, question: null, tool: null }
        : { ...next, isBusy: false }
    case 'beat':
      return next
    case 'end':
      // 途中だった作業と承認待ちは、プロセスと一緒に終わった。読む応答・質問・エラーは残す
      return {
        ...next,
        status: r.status === 'RUNNING' || r.status === 'WAITING_APPROVAL' ? 'IDLE' : r.status,
        isTurnOpen: false,
        isBusy: false,
        tool: null,
        endedAt: at,
      }
  }
}

/** タスク一覧や「次の一手」の箱を更新するだけの、Claude Desktop の裏方の道具 */
const HOUSEKEEPING = 'mcp__ccd_turn__'

/** 画面に出すツール名。MCP のツール(mcp__サーバ__ツール)は「ツール (サーバ)」にする。裏方の道具は null */
export function toolName(name: string): string | null {
  if (name.startsWith(HOUSEKEEPING)) return null
  const mcp = /^mcp__(.+?)__(.+)$/u.exec(name)
  if (mcp === null) return name
  const [, server = '', tool = ''] = mcp

  // 名前の付いていないサーバは ID で届く。出しても読めないので、ツール名だけにする
  return /^[0-9a-f]{8}-[0-9a-f-]{27}$/u.test(server) ? tool : `${tool} (${server})`
}

/** 保存先から読んだ値が、この版の記録の形をしているか */
export function isRecord(v: unknown): v is SessionRecord {
  if (typeof v !== 'object' || v === null) return false
  const r = v as Record<string, unknown>

  return (
    typeof r.id === 'string' &&
    typeof r.status === 'string' &&
    typeof r.seenAt === 'number' &&
    typeof r.project === 'string' &&
    typeof r.isTurnOpen === 'boolean' &&
    (r.suggestion === null || typeof r.suggestion === 'object')
  )
}

/** 指示に貼られたものを「(画像 2 枚、ファイル 1 件)」と書く。無ければ null */
export function attachedNote(types: readonly string[], w: Words): string | null {
  const parts = Object.entries(w.attached).flatMap(([type, counted]) => {
    const n = types.filter(t => t === type).length

    return n === 0 ? [] : [counted(n)]
  })
  const rest = types.filter(t => !(t in w.attached)).length
  if (rest > 0) parts.push(w.attachedOther(rest))

  return parts.length === 0 ? null : w.attachedNote(parts)
}

/** 最後の指示として出す文。文と、貼ったものの印 */
function promptLine(text: string, attached: readonly string[], w: Words): string | null {
  const lines = [text.trim() === '' ? null : cut(text.trim(), 2000), attachedNote(attached, w)].filter(v => v !== null)

  return lines.length === 0 ? null : lines.join('\n')
}

/** 応答の冒頭だけを出すときの長さ */
export const PREVIEW_CHARS = 400

/** 長い応答の冒頭。行の途中では切らない(1 行目が長すぎるときだけ、文字数で切る) */
export function preview(text: string, max = PREVIEW_CHARS): { text: string; isCut: boolean } {
  if ([...text].length <= max) return { text, isCut: false }
  const kept: string[] = []
  let used = 0
  for (const line of text.split('\n')) {
    used += [...line].length + 1
    if (used > max && kept.length > 0) break
    kept.push(line)
  }
  const head = kept.join('\n').trimEnd()

  return { text: [...head].length > max ? cut(head, max) : `${head}\n\n…`, isCut: true }
}

/** ユーザーが動かないと先へ進まない状態か(承認待ち・回答待ち・エラー) */
export const needsAttention = (s: Pick<TowerSession, 'status'>): boolean =>
  s.status === 'WAITING_APPROVAL' || s.status === 'WAITING_INPUT' || s.status === 'ERROR'

/** 応答が終わっていて、まだ確認していないか。止まってはいないので、要対応とは分けて出す */
export const isUnreadDone = (s: Pick<TowerSession, 'status' | 'isUnread'>): boolean =>
  s.status === 'COMPLETED' && s.isUnread

/**
 * 確認済みとして扱う時刻。自分のセッションの応答は、この会話に出ているので、いつも確認済み。
 * ほかのセッションは「確認済みにする」を押した時刻(押していなければ 0)
 */
export const readAtFor = (id: string, self: string | null, marked: unknown, now: number): number =>
  id === self ? now : typeof marked === 'number' ? marked : 0

/** 片付けたものとして隠せるか。用が残っていないもの(待機中・停止中・切断)だけ。未読や要対応は、片付けた印が残っていても隠さない */
export const canTidy = (s: Pick<TowerSession, 'status'>): boolean =>
  s.status === 'IDLE' || s.status === 'STOPPED' || s.status === 'DISCONNECTED'

/**
 * 片付けるアイコンを出すか。片付けると確認済みにもなるので、未確認の応答完了にも出す(押せば待機中になり、隠れる)。
 * 要対応と作業中には出さない。隠すと、止まったままになる
 */
export const offersTidy = (s: Pick<TowerSession, 'status' | 'isUnread'>): boolean => canTidy(s) || isUnreadDone(s)

/**
 * このセッションを一覧に載せるか。人のいない自動実行(`claude -p`、SDK を使うアプリ)は載せない。
 * Claude Desktop のセッションも「人が入力欄にいない」と届くことがあるので、Desktop の ID があれば載せる。
 * ただし、Desktop のセッションの中から起動された自動実行は、親の環境変数ごと Desktop の ID を引き継ぐ。
 * 親のセッション ID(parentId)が自分の ID と違えば、引き継いだだけなので載せない
 */
export const isTracked = (s: { isInteractive: boolean; id: string; hostId: string | null; parentId: string | null }): boolean =>
  s.isInteractive || (s.hostId !== null && (s.parentId === null || s.parentId === s.id))

/**
 * セッションが終わるとき、記録を残すか。プロセスが止まっただけなら残す(Claude Desktop のセッションは残っていて、開けば続けられる)。
 * 会話そのものが別の ID に移る(clear、resume)ときと、mod が外される(unload)ときは消す
 */
export const keepsRecord = (reason: string): boolean => reason !== 'clear' && reason !== 'resume' && reason !== 'unload'

/**
 * Claude Desktop のセッションごとに、前のプロセスの記録を除く。
 * プロセスが動き直すと ID が変わり、同じセッション(同じ hostId)の記録がもう 1 つできる。
 * 除くのは、止まったか生存の印が途絶えたもので、同じセッションにもっと新しい記録があるものだけ
 */
export function latestPerHost(records: SessionRecord[], now: number): SessionRecord[] {
  const isOver = (r: SessionRecord) => (r.endedAt ?? null) !== null || now - r.seenAt > STALE_MS

  return records.filter(
    r => r.hostId === null || !isOver(r) || !records.some(o => o.hostId === r.hostId && o.seenAt > r.seenAt),
  )
}

/** 片付けたままか。tidiedAt は片付けた時刻。そのあとに動き(指示、応答、要対応)があれば、また出す */
export const isTidied = (s: Pick<TowerSession, 'status' | 'since'>, tidiedAt: unknown): boolean =>
  canTidy(s) && typeof tidiedAt === 'number' && tidiedAt >= s.since

/** 待たせている時間を「12 分」「1 時間 5 分」の形にする。1 分未満は出さない */
export function waitedFor(ms: number, w: Words): string | null {
  const minutes = Math.floor(ms / 60_000)

  return minutes < 1 ? null : w.waited(minutes)
}

/** 並び順: 要対応を先に、長く待たせている順。次に未確認の応答完了、最後にそれ以外。どちらも動きの新しい順 */
export function inOrder(sessions: TowerSession[]): TowerSession[] {
  const urgent = sessions.filter(needsAttention).sort((a, b) => a.since - b.since)
  const done = sessions.filter(isUnreadDone).sort((a, b) => b.since - a.since)
  const rest = sessions.filter(s => !needsAttention(s) && !isUnreadDone(s)).sort((a, b) => b.since - a.since)

  return [...urgent, ...done, ...rest]
}

/** 入力欄の上の帯に出す 1 行。ほかのセッションに要対応が無ければ null */
export function bandText(sessions: TowerSession[], self: string | null, w: Words): string | null {
  const urgent = inOrder(sessions).filter(s => needsAttention(s) && s.id !== self)
  if (urgent.length === 0) return null
  const names = urgent
    .slice(0, 3)
    .map(s => w.bandItem(cut(s.label, 20), [w.status[s.status], s.waited].filter(Boolean).join(w.dot)))

  return w.band(urgent.length, names, urgent.length > 3)
}

/** リンクを、その OS の既定のアプリで開くコマンド。開き方の分からない OS では null(切り替えのボタンを出さない) */
export function openerFor(platform: string | undefined, link: string): string[] | null {
  if (platform === 'windows') return ['rundll32.exe', 'url.dll,FileProtocolHandler', link]
  if (platform === 'macos') return ['open', link]
  if (platform === 'linux') return ['xdg-open', link]

  return null
}

/** 帯が知らせている中身の印。手で閉じたあと、要対応が増えたり入れ替わったりしたら変わるので、帯はまた出る */
export function bandKey(sessions: TowerSession[], self: string | null): string {
  return sessions
    .filter(s => needsAttention(s) && s.id !== self)
    .map(s => `${s.id}:${s.since}`)
    .sort()
    .join('\n')
}

/** ツールの呼び出しから、何を対象にしているかを 1 つ拾う(コマンド、ファイル、検索語など) */
export function toolDetail(input: Record<string, unknown>): string | null {
  for (const key of ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'skill']) {
    const v = input[key]
    if (typeof v === 'string' && v.trim() !== '') return v.trim().split('\n')[0] ?? null
  }

  return null
}

/** パネルに出す形にする。readAt は確認済みとして扱う時刻(readAtFor) */
export function toSession(r: SessionRecord, readAt: number, now: number, w: Words): TowerSession {
  // 止まったセッションは生存の印を書かない。切断(印が途絶えた)とは分ける
  const isEnded = (r.endedAt ?? null) !== null
  const isStale = !isEnded && now - r.seenAt > STALE_MS
  const isUnread = r.completedAt !== null && r.completedAt > readAt
  // 質問で終わった応答を読んだうえで答えないと決めたものは、終わった応答として扱う
  const isDone = r.status === 'COMPLETED' || (r.status === 'WAITING_INPUT' && r.isInferred && !isUnread)
  // 応答は終わったが、裏のエージェントがまだ動いている。終わったものとして扱うと、裏の作業とぶつかる
  const isBackground = !isStale && isDone && r.isBusy === true
  // 「応答完了」は、読む応答があるという知らせ。読んだあとは、次の指示を待っているだけ
  const rested = isDone && !isUnread ? 'IDLE' : r.status
  const stopped = isEnded && rested === 'IDLE' ? 'STOPPED' : rested
  const status = isStale ? 'DISCONNECTED' : isBackground ? 'RUNNING' : stopped
  const hasQuestion = status === 'WAITING_INPUT'
  // 古い版の mod が書いた記録には、since と tool が無い
  const since = r.since ?? r.completedAt ?? r.seenAt
  const tool = r.tool ?? null
  const called = tool === null ? null : tool.detail === null ? tool.name : `${tool.name}: ${tool.detail}`
  const shown = { status, isUnread: isUnread && !isStale }

  return {
    id: r.id,
    hostId: isStale || isEnded ? null : r.hostId,
    openId: isStale ? null : r.hostId,
    label: r.title ?? (r.project !== '' ? r.project : w.noName),
    place: r.project,
    status,
    isInferred: r.isInferred && hasQuestion,
    isUnread: shown.isUnread,
    since,
    waited: needsAttention(shown) || isUnreadDone(shown) ? waitedFor(now - since, w) : null,
    activity: isBackground ? w.background : status === 'RUNNING' ? called : null,
    lastPrompt: r.lastPrompt,
    lastReport: r.lastReport,
    question: hasQuestion ? r.question : null,
    // 止まったセッションには送れないので、返事の候補は出さない
    replies: hasQuestion && !isEnded && r.suggestion !== null ? r.suggestion.replies : [],
    approval: status === 'WAITING_APPROVAL' ? called : null,
    error: r.error,
  }
}

/** AskUserQuestion の最初の質問文 */
export function questionFrom(input: Record<string, unknown>): string | null {
  const first = Array.isArray(input.questions) ? (input.questions[0] as Record<string, unknown> | undefined) : undefined
  const q = first?.question ?? input.question

  return typeof q === 'string' && q.trim() !== '' ? q.trim() : null
}

/** Claude Desktop がターンの終わりに出す「次の一手」の箱の、質問と返事の候補 */
export function suggestionFrom(input: Record<string, unknown>): { ask: string; replies: string[] } | null {
  const ask = typeof input.ask === 'string' ? input.ask.trim() : ''
  if (ask === '') return null
  const actions = Array.isArray(input.actions) ? (input.actions as Record<string, unknown>[]) : []
  const replies = actions
    // `action` を持つものはアプリ側の操作(コミットなど)で、文言を送っても同じことは起きない
    .filter(a => a.action === undefined || a.action === null)
    .map(a => (typeof a.label === 'string' ? a.label.trim() : ''))
    .filter(l => l !== '')

  return { ask, replies }
}
