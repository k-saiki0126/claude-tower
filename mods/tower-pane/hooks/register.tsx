import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type {
  SessionEvent,
  SessionRecord,
  TowerFolds,
  TowerOrder,
  TowerSession,
  TowerView,
} from '../types'
import { MAX_MESSAGE_CHARS, parseProposal, promptFor } from './order'
import {
  FORGET_MS,
  apply,
  bandText,
  inOrder,
  isTidied,
  isTracked,
  isUnreadDone,
  isRecord,
  keepsRecord,
  latestPerHost,
  offersTidy,
  readAtFor,
  needsAttention,
  openerFor,
  bandKey,
  newRecord,
  preview,
  questionFrom,
  suggestionFrom,
  toolDetail,
  toSession,
} from './record'
import { langFor, wordsFor } from './words'
import type { Words } from './words'

const PANE = 'tower'
const TITLE = 'Claude Tower'
// Claude の、自分の発言の吹き出しの色(実測)
const BUBBLE = '#262626'
// セッション切替のアイコン: 重なった 2 つの画面と右向きの矢印。
// デスクトップ版は SVG を画像として描くので、currentColor は周りの文字色を拾えない(黒になる)。
// テーマの明暗も mod からは読めないため、どちらの地でも見える中間のグレーで固定する
const SESSION_SWITCH_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#8c8c8c" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<path d="M6 16H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2"/>' +
  '<rect x="6" y="7" width="16" height="14" rx="2.5"/>' +
  '<path d="M10 14h8"/><path d="m15 11 3 3-3 3"/></svg>'
// 片付けるアイコン: ×印。ふたの付いた箱は、Claude Desktop のアーカイブと取り違える。色は切り替えのアイコンと同じ
const TIDY_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#8c8c8c" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<path d="M6 6l12 12"/><path d="M18 6 6 18"/></svg>'
const POLL_MS = 3000

const view = atom({ plugin: 'tower-pane', key: 'view' } as const, { kind: 'loading' } as TowerView, {
  shape: 'view-7',
})
// 「まとめて頼む」の進み具合。このパネルの中だけで持つ
const order = atom({ plugin: 'tower-pane', key: 'order' } as const, { kind: 'none' } as TowerOrder, { shape: 'order-1' })
const folds = atom({ plugin: 'tower-pane', key: 'folds' } as const, {} as TowerFolds, { shape: 'folds-1' })
// 操作の結果(送信待ちに追加した、断られた など)を 1 行で出す
const notice = atom({ plugin: 'tower-pane', key: 'notice' } as const, '', { shape: 'notice-2' })
// 入力欄ごとの送信回数。欄の key に含めて、送信のたびに新しい欄(=空)に描き直す
// セッションごとの、答え終えた質問。送った直後に枠を消す(相手に届いて状態が変わるまで数秒かかるため)
// 応答の全文を開いているセッション
const full = atom({ plugin: 'tower-pane', key: 'full' } as const, {} as Record<string, boolean>, { shape: 'full-1' })
const answered = atom({ plugin: 'tower-pane', key: 'answered' } as const, {} as Record<string, string>, { shape: 'answered-1' })
// 手で閉じた帯の中身の印
const dismissed = atom({ plugin: 'tower-pane', key: 'dismissed' } as const, '', { shape: 'dismissed-1' })
const sends = atom({ plugin: 'tower-pane', key: 'sends' } as const, {} as Record<string, number>, { shape: 'sends-1' })

// 状態ごとの色。Tower 本体の画面と同じ。ここに無い状態は灰色
const COLOR: Record<string, string> = {
  WAITING_APPROVAL: '#f2943c',
  WAITING_INPUT: '#62a3f5',
  ERROR: '#f0645f',
  COMPLETED: '#9cbd9f',
  RUNNING: '#58b368',
}
const GRAY = '#8b9198'

/** 画面と送る文の文言。言語は register の先頭で 1 回決める */
let w: Words

/** 実行環境のロケール。取得できなければ undefined */
function localeOf(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale
  } catch {
    return undefined
  }
}

type Json = Record<string, unknown>
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)

type Engine = EngineInterface

/** お知らせを出している時間 */
const NOTICE_MS = 6000

/** 操作の結果を 1 行で知らせる。しばらくしたら消す(あとから出たお知らせは消さない) */
async function tell($: Engine, line: string): Promise<void> {
  await update($, notice, () => line)
  $.clock.after(NOTICE_MS, () => update($, notice, old => (old === line ? '' : old)))
}

// 共有の保存先($.store)の鍵。セッションの記録はそのセッションだけが書き、
// 「確認済みにした時刻」はパネルが書く。書き手が違うので鍵を分けている
const SESSION = 'session:'
const READ = 'read:'
const TIDY = 'tidy:'

/** セッションの記録と、パネルがそのセッションについて書いた控えを消す */
async function forget($: Engine, id: string): Promise<void> {
  for (const prefix of [SESSION, READ, TIDY]) await $.store.delete(prefix + id)
}

/** 一覧に出すセッションを読む。長く音沙汰の無い記録は、読んだついでに消す。片付けたものは出さない */
async function sessionsNow($: Engine, now: number): Promise<TowerSession[]> {
  const records: SessionRecord[] = []
  for (const key of await $.store.keys()) {
    if (!key.startsWith(SESSION)) continue
    const record = await $.store.get(key)
    // 形の違う記録は、別の版の mod が書いたもの。消さずに読み飛ばす
    if (!isRecord(record)) continue
    if (now - record.seenAt > FORGET_MS) {
      await forget($, record.id)
      continue
    }
    records.push(record)
  }
  const found: TowerSession[] = []
  for (const record of latestPerHost(records, now)) {
    const readAt = readAtFor(record.id, mine?.id ?? null, await $.store.get(READ + record.id), now)
    const session = toSession(record, readAt, now, w)
    if (!isTidied(session, await $.store.get(TIDY + record.id))) found.push(session)
  }

  return found
}

async function refresh($: Engine): Promise<void> {
  let fresh: TowerView
  try {
    const now = await $.clock.now()
    const sessions = inOrder(await sessionsNow($, now))
    fresh = { kind: 'ok', sessions }
  } catch {
    // 保存先が読めなかった回は、前の表示のままにする
    return
  }
  await update($, view, old => (JSON.stringify(old) === JSON.stringify(fresh) ? old : fresh))
}

/** いま出ている質問を見分ける印。次の質問が来たら変わるので、枠はまた出る */
const asked = (s: TowerSession): string => `${s.question ?? ''}\n${s.replies.join('\n')}`

/** 同じ宛先・同じ文面の指示を二重送信とみなす間隔 */
const DOUBLE_SEND_MS = 30_000
const recent = new Map<string, number>()

/** 相手のセッションへ直接届けて、結果を 1 行にする。届いたか分からないときは送り直さない */
async function carry($: Engine, sessionId: string, label: string, body: string): Promise<string> {
  const now = await $.clock.now()
  const key = `${sessionId}\n${body}`
  if ([...body].length > MAX_MESSAGE_CHARS) return w.tooLong(MAX_MESSAGE_CHARS)
  if (now - (recent.get(key) ?? -DOUBLE_SEND_MS) < DOUBLE_SEND_MS) {
    return w.doubleSend
  }
  recent.set(key, now)
  try {
    const sent = await $.session.send({ to: { sessionId }, text: `${w.envelope}\n${body}` })
    if (sent.isDelivered) return w.sentTo(label)
    recent.delete(key)

    return w.notSentTo(label, sent.reason)
  } catch {
    return w.unsureSentTo(label)
  }
}

/** カードの入力欄や返事の候補から、そのセッションへ */
async function deliver($: Engine, s: TowerSession, body: string): Promise<void> {
  const line = await carry($, s.id, s.label, body)
  await tell($, line)
  await refresh($)
}

/** いまパネルに出ているセッション */
async function shown($: Engine): Promise<TowerSession[]> {
  const now = await read($, view)

  return now.kind === 'ok' ? now.sessions : []
}

/** 「まとめて頼む」: 回答と、送信先ごとの文面の案を作る。ここでは何も送らない */
async function propose($: Engine, text: string): Promise<void> {
  await update($, order, (): TowerOrder => ({ kind: 'thinking', text }))
  let next: TowerOrder
  try {
    await refresh($)
    const sessions = await shown($)
    const reply = await $.model.complete({
      model: await $.session.model(),
      system: w.system,
      prompt: promptFor(sessions, mine?.id ?? null, text, w),
      maxTokens: 8000,
    })
    if (reply.isAnswered) {
      const parsed = parseProposal(reply.text, sessions, mine?.id ?? null, w)
      next = parsed.isOk
        ? { kind: 'proposed', text, proposal: parsed.proposal }
        : { kind: 'failed', text, reason: parsed.reason }
    } else {
      next = { kind: 'failed', text, reason: w.noDraftFor(reply.reason) }
    }
  } catch {
    next = { kind: 'failed', text, reason: w.noDraft }
  }
  // 作っている間に取り消されていたら、案は出さない
  await update($, order, old => (old.kind === 'thinking' && old.text === text ? next : old))
}

/** ユーザーが案を確認した。書かれた宛先と文面のまま届ける */
async function approve($: Engine): Promise<void> {
  const now = await read($, order)
  if (now.kind !== 'proposed') return
  // 押し直しで二度送らないよう、先に確認待ちを抜ける
  await update($, order, (): TowerOrder => ({ kind: 'sent', text: now.text, results: [] }))
  await refresh($)
  const live = new Set((await shown($)).filter(s => s.hostId !== null).map(s => s.id))
  const results: { to: string; message: string; outcome: string }[] = []
  for (const d of now.proposal.deliveries) {
    // 確認のあとに終了したセッションへは送らない
    const outcome = live.has(d.sessionId)
      ? await carry($, d.sessionId, d.to, d.message)
      : w.gone(d.to)
    results.push({ to: d.to, message: d.message, outcome })
  }
  await update($, order, (): TowerOrder => ({ kind: 'sent', text: now.text, results }))
}

async function markRead($: Engine, sessions: TowerSession[]): Promise<void> {
  let line = w.markedRead
  try {
    const now = await $.clock.now()
    for (const s of sessions) await $.store.set(READ + s.id, now)
  } catch {
    line = w.notMarkedRead
  }
  await tell($, line)
  await refresh($)
}

/** 一覧から片付ける。セッションは終わらせない。動きがあれば、また出る */
async function tidy($: Engine, s: TowerSession): Promise<void> {
  let line = w.tidied(s.label)
  try {
    const now = await $.clock.now()
    // 片付けるのは、用が済んだということ。確認済みにもする。
    // 自分のセッションの応答は、自分のパネルでは確認済みでも、ほかのセッションのパネルでは未確認のまま。
    // 片付けの印だけだと、ほかのパネルには「応答完了(未確認)」として出続ける
    await $.store.set(READ + s.id, now)
    await $.store.set(TIDY + s.id, now)
  } catch {
    line = w.notTidied
  }
  await tell($, line)
  await refresh($)
}

// ---- このセッション自身の記録 ----

/** 生存の印を書く間隔 */
const BEAT_MS = 60_000
/** セッション名を探す、会話記録の末尾の長さ */
const TITLE_TAIL = 256 * 1024

// 書くのはこのセッションだけなので、手元の値を正として保存先に写す。
// 出来事は届いた順に 1 つずつ反映する
let mine: SessionRecord | null = null
/** このセッションが動いている OS。セッションを切り替えるリンクの開き方を決める */
let platform: string | undefined
let saving: Promise<unknown> = Promise.resolve()

/** 保存・表示する文字列は伏せ字を通す。通せなかったものは出さない */
async function safe($: Engine, s: string): Promise<string> {
  try {
    return await $.session.redact(s.slice(0, 20_000))
  } catch {
    return w.notRedacted
  }
}

/** Claude Desktop が付けたセッション名。会話記録の中の、名前の行だけを読む */
async function titleOf($: Engine): Promise<string | null> {
  try {
    const { transcriptPath } = await $.session.info()
    const { size } = await $.fs.stat(transcriptPath)
    const tail = await $.fs.read(transcriptPath, { as: 'text', offset: Math.max(0, size - TITLE_TAIL), length: TITLE_TAIL })
    const found = [...tail.matchAll(/"(?:customTitle|aiTitle)":"((?:[^"\\]|\\.)*)"/g)].pop()

    return found?.[1] === undefined ? null : text(JSON.parse(`"${found[1]}"`))
  } catch {
    return null
  }
}

const sessionLink = (hostId: string) => `claude://claude.ai/epitaxy/${hostId}`

function record($: Engine, event: () => SessionEvent | Promise<SessionEvent>): Promise<unknown> {
  saving = saving
    .then(async () => {
      if (mine === null) return
      mine = apply(mine, await event(), await $.clock.now(), w)
      await $.store.set(SESSION + mine.id, mine)
    })
    .catch(() => undefined)

  return saving
}

/** 記録を始める。読み込み直しのときは、保存先に残っている自分の記録から続ける。自動実行のセッションは記録しない */
function open($: Engine, isInteractive: boolean): Promise<unknown> {
  saving = saving
    .then(async () => {
      const id = await $.session.id()
      const hostId = text(await $.env.get('CLAUDE_CODE_HOST_SESSION_ID'))
      const parentId = text(await $.env.get('CLAUDE_CODE_SESSION_ID'))
      // mine が null のままなら、あとの出来事は何も書かない
      if (!isTracked({ isInteractive, id, hostId, parentId })) return
      const now = await $.clock.now()
      const kept = await $.store.get(SESSION + id)
      // 古い版の mod が書いた記録には無い項目を、既定で埋める
      const base = isRecord(kept) ? { ...newRecord(id, now), ...kept } : newRecord(id, now)
      const cwd = await $.session.cwd()
      platform = await $.session
        .info()
        .then(info => info.platform)
        .catch(() => undefined)
      mine = {
        ...base,
        // 止まっていたセッションが、同じ ID でまた動き出した
        endedAt: null,
        seenAt: now,
        hostId,
        project: cwd.split(/[\\/]/).filter(part => part !== '').pop() ?? '',
        title: (await titleOf($)) ?? base.title,
      }
      await $.store.set(SESSION + id, mine)
    })
    .catch(() => undefined)

  return saving
}

export const register: Register = (on, options) => {
  w = wordsFor(langFor(options.language, localeOf()))

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'tower-pane', description: w.commandDescription })
    void open($, e.isInteractive).then(() => refresh($))
    $.clock.every(BEAT_MS, () => record($, () => ({ kind: 'beat' })))
    $.clock.every(POLL_MS, () => refresh($))
    void $.ui.open({ id: PANE, title: TITLE })

    return next(e)
  })

  on('session.state', ($, e, next) => {
    void record($, () =>
      e.status === 'waiting' ? { kind: 'waiting', waitingFor: e.waitingFor ?? '' } : { kind: e.status },
    )

    return next(e)
  })

  on('prompt.submit', ($, e, next) => {
    if (e.isMeta !== true) {
      // 貼られたものは、種類だけを控える。中身は読まない
      const attached = (e.attachments ?? []).map(a => a.type)
      void record($, async () => ({ kind: 'prompt', text: await safe($, e.text), attached }))
    }

    return next(e)
  })

  // ツールの呼び出しは、内容を変えずにそのまま通す。記録するのは、ツール名と、対象を 1 つだけ
  on('tool.call', ($, e, next) => {
    // サブエージェントの呼び出しは、このセッションの状態には数えない
    if (e.agentId !== undefined) return next(e)
    const input = e as unknown as Json
    const name = String(input.tool ?? '')
    void record($, async () => {
      const detail = toolDetail(input)

      return { kind: 'tool', name, detail: detail === null ? null : await safe($, detail) }
    })
    // ユーザーの回答を待つツール。待っていること自体は session.state が知らせるので、ここでは質問文だけを拾う
    if (name === 'AskUserQuestion') {
      void record($, async () => {
        const question = questionFrom(input)

        return { kind: 'ask', question: question === null ? null : await safe($, question) }
      })
    }
    if (name === 'ExitPlanMode') void record($, () => ({ kind: 'ask', question: w.planQuestion }))
    // Claude Desktop がターンの終わりに出す「次の一手」の箱
    const suggestion = name === 'mcp__ccd_turn__wrap_up' ? suggestionFrom(input) : null
    if (suggestion !== null) {
      void record($, async () => ({
        kind: 'suggest',
        ask: await safe($, suggestion.ask),
        replies: await Promise.all(suggestion.replies.map(reply => safe($, reply))),
      }))
    }

    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) {
      void record($, async () => ({ kind: 'complete', reason: e.reason, text: await safe($, e.answer) })).then(
        async () => {
          const title = await titleOf($)
          if (title !== null && mine !== null && title !== mine.title) {
            mine = { ...mine, title }
            await record($, () => ({ kind: 'beat' }))
          }
        },
      )
    }

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    // プロセスが止まっただけなら、記録は消さずに「停止中」として残す。未確認の応答が一覧から消えないようにする
    const isKept = keepsRecord(e.reason)
    if (isKept) void record($, () => ({ kind: 'end' }))
    await saving
    const id = mine?.id
    mine = null
    if (id !== undefined && !isKept) {
      try {
        await forget($, id)
      } catch {
        // 消せなかった記録は、生存の印が古くなれば一覧から消える
      }
    }

    return next(e)
  })

  on('command.run', { command: 'tower-pane' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })

    return { text: w.commandDone }
  })

  // 入力欄の上の帯: ほかのセッションに要対応があるときだけ、1 行で知らせる
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const now = await read($, view)
    const line =
      e.props.hasSurvey || now.kind !== 'ok'
        ? null
        : bandText(now.sessions, mine?.id ?? null, w)
    if (line === null || now.kind !== 'ok') return next(e)
    // 手で閉じた帯は、要対応の顔ぶれが変わるまで出さない
    const key = bandKey(now.sessions, mine?.id ?? null)
    if ((await read($, dismissed)) === key) return next(e)
    // パネルを見ているあいだは、同じことを帯で重ねて知らせない
    const panes = await $.ui.panes().catch(() => [])
    if (panes.some(pane => pane.id === PANE && pane.isShown && pane.isPlaced)) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)

    return (
      <Box flexDirection="row" gap={1} alignItems="center">
        <Box flexGrow={1} flexShrink={1}>
          <Text size="caption" color="#f2943c" wrap="truncate-end">
            {line}
          </Text>
        </Box>
        <Button key="band:open" plain label={w.openTower} onPress={() => $.ui.open({ id: PANE, title: TITLE })} />
        <Button key="band:close" plain dimColor label={w.close} onPress={() => update($, dismissed, () => key)} />
      </Box>
    )
  })

  // 会話の行の右クリック: 閉じたパネルを出し直す入口。Claude Desktop のパネルの一覧には mod の項目を足せない
  on('ui.render', { component: 'ContextMenu' }, ($, e) => {
    const { Button } = $.ui.resolve(e)

    return <Button key="menu:open" label={w.openTower} onPress={() => $.ui.open({ id: PANE, title: TITLE })} />
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Markdown } = $.ui.resolve(e)
    // 絵のアイコンは端末版には無い。そこでは文字の矢印にする
    const Svg = e.surface === 'terminal' ? null : $.ui.resolve(e).Svg
    const now = await read($, view)
    const folded = await read($, folds)
    const line = await read($, notice)
    const plan = await read($, order)

    if (now.kind === 'loading') return <Text dimColor>{w.loading}</Text>
    // 自分のセッションには直接送れない。入力はこの会話の入力欄でできるので、カードには出さない
    const self = mine?.id ?? null

    // 手で開閉した結果は、その状態のあいだだけ覚える。状態が変わったら(要対応になった、など)既定に戻す
    const foldKey = (s: TowerSession) => `${s.id}\n${s.since}`
    // 自分のセッションへの質問は会話側に出ている。パネルでは要対応に数えない
    const urgent = (s: TowerSession) => needsAttention(s) && s.id !== self
    const isOpen = (s: TowerSession) => folded[foldKey(s)] ?? urgent(s)
    const send = (s: TowerSession | null, message: string) => {
      const body = message.trim()
      if (body === '') return
      const field = s ? s.id : 'tower'
      // このセッションに何か送ったら、出ていた質問には答えたものとして枠を消す
      if (s) update($, answered, old => ({ ...old, [s.id]: asked(s) }))
      update($, sends, old => ({ ...old, [field]: (old[field] ?? 0) + 1 }))
      void (s ? deliver($, s, body) : propose($, body))
    }

    const sent = await read($, sends)
    const done = await read($, answered)
    const unfolded = await read($, full)

    const card = (s: TowerSession) => {
      const st = { label: w.status[s.status] ?? w.status.UNKNOWN, color: COLOR[s.status] ?? GRAY }
      const open = isOpen(s)
      // 長い応答は冒頭だけ。全文は押して開く
      const report = s.lastReport === null ? null : preview(s.lastReport)
      const isWhole = report === null || !report.isCut || unfolded[s.id] === true

      return (
        // 見出しのボタンそのものがカード。地の色はカーソルを乗せたときしか付かないので、ボタンの中に枠を引く
        <Box key={s.id} flexDirection="column" gap={1} width="100%">
          <Box flexDirection="row" gap={1} alignItems="center">
            {/* 縦並びの箱に入れると、ボタンが箱の幅いっぱいに広がる(横並びのままだと中身の幅に縮む) */}
            {/* minWidth 0 が無いと、箱は中身の幅より狭くならず、長い名前がパネルの外へはみ出す */}
            <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0}>
              {/* 見出しの行は丸ごと 1 つのボタン。行のどこを押しても開閉する */}
              <Button
                key={`fold:${s.id}`}
                plain
                label={`${open ? '▾' : '▸'} ${s.label}`}
                onPress={() =>
                  update($, folds, old => ({
                    // このセッションの古い控えは捨てる
                    ...Object.fromEntries(Object.entries(old).filter(([key]) => !key.startsWith(`${s.id}\n`) && key !== s.id)),
                    [foldKey(s)]: !open,
                  }))
                }
              >
                <Box
                  flexDirection="column"
                  width="100%"
                  minWidth={0}
                  paddingY={1}
                  paddingX={1}
                  borderStyle="round"
                  borderColor={urgent(s) ? st.color : 'promptBorder'}
                >
                  <Box flexDirection="row" gap={1} alignItems="center" width="100%" minWidth={0}>
                    <Text color={st.color}>●</Text>
                    <Box flexGrow={1} flexShrink={1} minWidth={0}>
                      <Text weight="semibold" wrap="truncate-end">
                        {`${open ? '▾' : '▸'} ${s.label}`}
                      </Text>
                    </Box>
                    {/* 名前が長いときに縮むのは名前だけ。印と状態は縮めない(縮むと 1 文字ずつ縦に折れる) */}
                    {s.id === self && (
                      <Box flexShrink={0}>
                        <Text size="caption" dimColor>
                          {w.thisSession}
                        </Text>
                      </Box>
                    )}
                    <Box flexShrink={0}>
                      <Text size="caption" color={st.color}>
                        {st.label}
                        {s.isInferred ? w.inferred : ''}
                        {s.waited !== null ? `${w.dot}${s.waited}` : ''}
                      </Text>
                    </Box>
                  </Box>
                  {s.status === 'RUNNING' && s.activity !== null && (
                    <Text size="caption" dimColor wrap="truncate-end">
                      {s.activity}
                    </Text>
                  )}
                </Box>
              </Button>
            </Box>
            {/* 切り替えのアイコンが右端にそろうよう、片付けるアイコンはその左に置く */}
            {offersTidy(s) && (
              // 作業中の長い 1 行に押されても、アイコンは縮めない
              <Box flexShrink={0}>
                <Button key={`tidy:${s.id}`} plain label={w.tidy} onPress={() => tidy($, s)}>
                  {Svg !== null ? <Svg source={TIDY_ICON} alt={w.tidy} width={20} height={20} /> : '×'}
                </Button>
              </Box>
            )}
            {s.openId !== null && openerFor(platform, '') !== null && (
              <Box flexShrink={0}>
                <Button
                  key={`open:${s.id}`}
                  plain
                  label={w.switchSession}
                  onPress={async () => {
                    // Claude Desktop がそのセッションを開くリンクを、OS の既定の開き方で開く
                    const command = openerFor(platform, sessionLink(s.openId ?? ''))
                    if (command !== null) await $.process.run(command)
                  }}
                >
                  {Svg !== null ? <Svg source={SESSION_SWITCH_ICON} alt={w.switchSession} width={20} height={20} /> : '↗'}
                </Button>
              </Box>
            )}
          </Box>
          {/* 開いた中身は、見出しより少し内側に寄せて、どのセッションのものか分かるようにする */}
          {open && (
            <Box flexDirection="column" gap={1} width="100%" paddingX={2}>
            {open && s.place !== '' && (
              <Text size="caption" dimColor wrap="truncate-end">
                {s.place}
              </Text>
            )}
            {open && s.lastPrompt !== null && s.lastPrompt.trim() !== '' && (
              <Box
                alignSelf="flex-end"
                backgroundColor={BUBBLE}
                borderStyle="round"
                borderColor={BUBBLE}
                paddingX={2}
                paddingY={1}
              >
                <Text maxLines={6}>{s.lastPrompt}</Text>
              </Box>
            )}
            {open && s.lastReport !== null && report !== null && <Markdown text={isWhole ? s.lastReport : report.text} />}
            {open && report !== null && report.isCut && (
              <Box flexDirection="row">
                <Button
                  key={`more:${s.id}`}
                  plain
                  dimColor
                  label={isWhole ? w.showLess : w.showMore}
                  onPress={() => update($, full, old => ({ ...old, [s.id]: !isWhole }))}
                />
              </Box>
            )}
            {open && s.error !== null && <Text color="#f0645f">{s.error}</Text>}
            {open && s.status === 'WAITING_APPROVAL' && (
              <Box flexDirection="column">
                {s.approval !== null && (
                  <Text size="caption" dimColor>
                    {w.lastTool}
                  </Text>
                )}
                {s.approval !== null && <Text mono>{s.approval}</Text>}
                <Text size="caption" dimColor>
                  {w.approveThere}
                </Text>
              </Box>
            )}
            {/* 自分のセッションへの質問は、会話側に同じ箱が出ている。ここには重ねて出さない */}
            {open && s.id !== self && done[s.id] !== asked(s) && (s.replies.length > 0 || (s.question !== null && !(s.isInferred && s.lastReport !== null && isWhole))) && (
              // Claude の「次の一手」の箱と同じ、枠で囲んだ質問と返事の候補
              <Box
                flexDirection="column"
                gap={1}
                width="100%"
                borderStyle="round"
                borderColor="promptBorder"
                paddingX={2}
                paddingY={1}
              >
                {s.question !== null && <Text weight="semibold">{s.question}</Text>}
                {s.replies.length > 0 && (
                  <Box flexDirection="row" gap={1} flexWrap="wrap">
                    {s.replies.map((label, i) => (
                      <Button
                        key={`reply:${s.id}:${i}`}
                        label={label}
                        variant={i === 0 ? 'primary' : 'secondary'}
                        onPress={() => send(s, label)}
                      />
                    ))}
                  </Box>
                )}
              </Box>
            )}
            {open && (s.status === 'COMPLETED' || s.status === 'WAITING_INPUT') && s.isUnread && (
              <Box flexDirection="row">
                <Button
                  key={`read:${s.id}`}
                  label={w.markRead}
                  variant="secondary"
                  onPress={() => markRead($, [s])}
                />
              </Box>
            )}
            {open && s.hostId === null && s.openId !== null && s.id !== self && (
              <Text size="caption" dimColor>
                {w.resumeThere}
              </Text>
            )}
            {open && s.hostId !== null && s.id !== self && (
              <Box flexDirection="column" width="100%">
                <Input
                  key={`say:${s.id}:${sent[s.id] ?? 0}`}
                  rows={3}
                  submitLabel={w.send}
                  placeholder={s.status === 'WAITING_INPUT' ? w.answerHere : w.instructHere}
                  onSubmit={value => send(s, value)}
                />
                {/* ここからの返事は、相手には別セッションからのメッセージとして届き、本人の確認にはならない */}
                {s.status === 'WAITING_INPUT' && (
                  <Text size="caption" dimColor>
                    {w.confirmThere}
                  </Text>
                )}
              </Box>
            )}
            </Box>
          )}
        </Box>
      )
    }

    const close = (label: string) => (
      <Button key="order:close" label={label} variant="secondary" onPress={() => update($, order, (): TowerOrder => ({ kind: 'none' }))} />
    )
    // 「まとめて頼む」の進み具合: 作成中 → 案(確認待ち)→ 送信の結果
    const planned =
      plan.kind === 'none' ? null : (
        <Box flexDirection="column" gap={1} paddingY={1}>
          <Box flexDirection="row" gap={1}>
            <Box flexGrow={1} flexShrink={1}>
              <Text maxLines={3}>{plan.text}</Text>
            </Box>
            <Text size="caption" color={plan.kind === 'proposed' && plan.proposal.deliveries.length > 0 ? '#f2943c' : 'inactive'}>
              {plan.kind === 'thinking'
                ? w.drafting
                : plan.kind === 'failed'
                  ? w.failed
                  : plan.kind === 'sent'
                    ? plan.results.length === 0 ? w.sending : w.sent
                    : plan.proposal.deliveries.length > 0 ? w.toConfirm : w.answer}
            </Text>
          </Box>
          {plan.kind === 'failed' && <Text color="#f0645f">{plan.reason}</Text>}
          {plan.kind === 'proposed' && plan.proposal.answer !== null && <Markdown text={plan.proposal.answer} />}
          {plan.kind === 'proposed' &&
            plan.proposal.deliveries.map(d => (
              <Box flexDirection="column">
                <Text size="caption" dimColor>
                  {w.to(d.to)}
                </Text>
                <Text>{d.message}</Text>
              </Box>
            ))}
          {plan.kind === 'proposed' && plan.proposal.note !== null && (
            <Text size="caption" dimColor>
              {plan.proposal.note}
            </Text>
          )}
          {plan.kind === 'sent' &&
            plan.results.map(r => (
              <Box flexDirection="column">
                <Text size="caption" dimColor>
                  {r.outcome}
                </Text>
                <Text maxLines={4}>{r.message}</Text>
              </Box>
            ))}
          <Box flexDirection="row" gap={1}>
            {plan.kind === 'proposed' && plan.proposal.deliveries.length > 0 && (
              <Button key="order:ok" label={w.sendThis} variant="primary" onPress={() => approve($)} />
            )}
            {plan.kind === 'thinking' || (plan.kind === 'proposed' && plan.proposal.deliveries.length > 0)
              ? close(w.cancel)
              : close(w.close)}
          </Box>
        </Box>
      )

    // 節の見出し。小さな文字と件数だけにして、区切りは余白で付ける
    const section = (title: string, count?: number, color?: string) => (
      <Box flexDirection="row" gap={1} paddingTop={1}>
        <Text size="caption" weight="semibold" color={color}>
          {title}
        </Text>
        {count !== undefined && (
          <Text size="caption" dimColor>
            {count}
          </Text>
        )}
      </Box>
    )
    // カードは枠で区切られるので、間に線は引かない
    const divided = <T,>(items: T[], draw: (item: T) => JSX.Element): JSX.Element[] => items.map(draw)

    const attention = now.sessions.filter(urgent)
    const finished = now.sessions.filter(isUnreadDone)
    const others = now.sessions.filter(s => !urgent(s) && !isUnreadDone(s))

    return (
      <Box flexDirection="column" gap={1}>
        {line !== '' && <Text size="caption">{line}</Text>}

        {/* 何も起きていないときは静かに、要対応があるときだけ色を付けて目立たせる。空の節は出さない */}
        {attention.length > 0 && section(w.attention, attention.length, '#f2943c')}
        {divided(attention, card)}

        {/* 応答が終わっただけのものは、止まってはいない。要対応を埋めないよう、節を分けて閉じたまま並べる */}
        {finished.length > 0 && section(w.finished, finished.length)}
        {divided(finished, card)}
        {finished.length > 1 && (
          <Box flexDirection="row">
            <Button key="read:all" label={w.markAllRead} variant="secondary" onPress={() => markRead($, finished)} />
          </Box>
        )}

        {others.length > 0 && section(w.sessions, others.length)}
        {divided(others, card)}

        {now.sessions.length === 0 && <Text dimColor>{w.noSessions}</Text>}

        {section(w.ask)}
        {planned}
        {plan.kind !== 'thinking' && (
          <Box flexDirection="column" width="100%">
            <Input
              key={`say:tower:${sent.tower ?? 0}`}
              rows={3}
              submitLabel={w.draft}
              placeholder={w.askExample}
              onSubmit={value => send(null, value)}
            />
          </Box>
        )}
      </Box>
    )
  })
}
