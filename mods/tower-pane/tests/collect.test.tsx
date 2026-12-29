import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { isTidied, newRecord, readAtFor, toSession } from '../hooks/record'
import { wordsFor } from '../hooks/words'
import type { SessionRecord } from '../types'

const PANE = {
  plugin: 'tower-pane',
  component: 'Pane',
  requestId: 'tower',
  props: {
    title: 'Claude Tower',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const BAND = {
  plugin: 'tower-pane',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 60, scroll: PANE.props.scroll, view: {} },
} as const

/** mod の下に立つエンジンの代わり。モデルは reply を返し、渡された文と、届けた文を控える */
function engine(
  on: On,
  store: Map<string, unknown>,
  reply: string,
  env: Record<string, string> = { CLAUDE_CODE_HOST_SESSION_ID: 'local_me' },
) {
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, e.value)

    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    store.delete(e.key)

    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...store.keys()] }))
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.env(on, env)
  on('command.register', () => ({ value: { command: 'tower-pane' } }))
  const opened: string[] = []
  on('ui.open', (_, e) => {
    opened.push(e.id)

    return { value: { isPlaced: true } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.id', () => ({ value: 'me' }))
  on('session.cwd', () => ({ value: 'C:/work/claude-tower' }))
  on('session.redact', (_, e) => ({ value: e.text }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.model', () => ({ value: 'claude-test' }))
  const asked: string[] = []
  on('model.complete', (_, e) => {
    asked.push(`${e.system ?? ''}\n\n${e.prompt}`)

    return {
      value: {
        isAnswered: true,
        text: reply,
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        model: 'claude-test',
      },
    }
  })
  const delivered: { to: string; text: string }[] = []
  on('session.send', (_, e) => {
    delivered.push({ to: e.to, text: e.text })

    return { isDelivered: true as const }
  })

  return { clock, asked, delivered, opened }
}

test('自分の出来事を共有の保存先に書き、別のセッションの記録と並べてパネルに出す', { options: { language: 'ja' } }, async ($, on) => {
  // 別のセッションの mod が書いた記録
  // 保存先はテストの中に持ち、あとで中身を直接確かめる
  const store = new Map<string, unknown>(Object.entries({
    'session:other': {
      ...newRecord('other', 1_000_000),
      title: '請求の修正',
      project: 'billing',
      hostId: 'local_other',
      status: 'WAITING_INPUT',
      question: '方針 A で進めますか?',
    },
    'session:done': {
      ...newRecord('done', 1_000_000),
      title: '資料の整理',
      project: 'docs',
      hostId: 'local_done',
      status: 'COMPLETED',
      lastReport: '整理しました。',
      completedAt: 1_000_000,
    },
  }))
  const { clock, asked, delivered } = engine(
    on,
    store,
    '{"answer": "請求の修正に伝えます", "note": null, "deliveries": [{"session_id": "other", "message": "方針 A で進めてください"}]}',
  )

  await $.session.start({ cwd: 'C:/work/claude-tower', surface: 'desktop', isInteractive: true })
  await $.session.state({ status: 'busy' })
  await $.prompt.submit({ text: 'テストを直して', wait: false, origin: { kind: 'composer' } })
  await $.turn.complete({ answer: '直しました。', reason: 'answer', durationMs: 10, isAborted: false, turnId: 't1' })
  await $.session.state({ status: 'idle' })

  // パネルは一定間隔で保存先を読み直す
  await clock.advance(3000)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // 別のセッションは、書かれていた記録のとおりに出る。送信欄が付く
  expect((await ui.find({ type: 'Button', key: 'fold:other' }))?.props.label).toBe('▾ 請求の修正')
  expect((await ui.find({ type: 'Text', text: /方針 A/ }))?.text).toBe('方針 A で進めますか?')
  expect(await ui.find({ type: 'Input', key: 'say:other:0' })).toBeDefined()
  // 回答待ちの入力欄には、実行前の確認は相手のセッションで直接答えるよう案内が付く
  expect(await ui.find({ type: 'Text', text: /^実行前の確認/ })).toBeDefined()
  // 自分のセッションの応答は、この会話に出ている。未確認には数えず、待機中と出す。送信欄は付かない
  expect((await ui.find({ type: 'Button', key: 'fold:me' }))?.props.label).toBe('▸ claude-tower')
  await ui.press({ key: 'fold:me' })
  expect(await ui.find({ type: 'Button', key: 'read:me' })).toBeUndefined()
  expect(await ui.find({ type: 'Input', key: 'say:me:0' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^待機中$/ }))?.text).toBe('待機中')

  // ほかのセッションの応答完了は要対応ではないので、閉じたまま出る。開くと、確認済みにできる
  // 未確認のうちから、片付けるアイコンは出ている(押すと確認済みにもなる)
  expect((await ui.find({ type: 'Text', text: /^応答完了\(未確認\)$/ }))?.text).toBe('応答完了(未確認)')
  expect((await ui.find({ type: 'Button', key: 'fold:done' }))?.props.label).toBe('▸ 資料の整理')
  expect((await ui.find({ type: 'Button', key: 'tidy:done' }))?.props.label).toBe('一覧から片付ける')
  await ui.press({ key: 'fold:done' })
  // 回答待ちでないセッションの入力欄には、案内を出さない
  expect((await ui.findAll({ type: 'Text', text: /^実行前の確認/ })).length).toBe(1)

  // 確認済みにすると、未読ではなくなる。結果のお知らせは、しばらくすると消える
  await ui.press({ key: 'read:done' })
  expect(await ui.find({ type: 'Button', key: 'read:done' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^確認済みにしました$/ }))?.text).toBe('確認済みにしました')
  await clock.advance(6000)
  expect(await ui.find({ type: 'Text', text: /^確認済みにしました$/ })).toBeUndefined()

  // 読んだあとは片付けられる。一覧から消えるが、記録は残る(セッションは終わっていない)
  expect((await ui.find({ type: 'Button', key: 'tidy:done' }))?.props.label).toBe('一覧から片付ける')
  await ui.press({ key: 'tidy:done' })
  expect(await ui.find({ type: 'Button', key: 'fold:done' })).toBeUndefined()
  expect(store.has('session:done')).toBe(true)
  // 片付けたセッションに動きがあると、また出る
  store.set('session:done', { ...(store.get('session:done') as SessionRecord), status: 'RUNNING', since: 1_020_000, seenAt: 1_020_000 })
  await clock.advance(3000)
  expect(await ui.find({ type: 'Button', key: 'fold:done' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'tidy:done' })).toBeUndefined()

  // 「まとめて頼む」: 案を作るだけで、確認するまで送らない
  await ui.input({ key: 'say:tower:0', text: '請求の修正に、方針 A で進めるよう伝えて' })
  await clock.settle()
  expect(asked.length).toBe(1)
  expect(asked[0]).toContain('"session_id": "other"')
  expect((await ui.find({ type: 'Text', text: /^方針 A で進めて/ }))?.text).toBe('方針 A で進めてください')
  expect(delivered).toEqual([])

  // 確認すると、案に書かれた宛先と文面のまま届ける
  await ui.press({ key: 'order:ok' })
  await clock.settle()
  expect(delivered).toEqual([
    { to: 'other', text: '【Claude Tower 経由のユーザー指示】\n方針 A で進めてください' },
  ])
  expect(await ui.find({ type: 'Button', key: 'order:ok' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /に送りました/ }))?.text).toBe('「請求の修正」に送りました')

  // 見出しは、中身のある節だけ。自分のセッションには印が付く
  expect((await ui.find({ type: 'Text', text: /^要対応$/ }))?.text).toBe('要対応')
  expect(await ui.find({ type: 'Text', text: /^応答完了\(未確認\)$/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^このセッション$/ }))?.text).toBe('このセッション')
  await ui.unmount()

  // 入力欄の上の帯: ほかのセッションの要対応を 1 行で知らせる。自分のセッションは数えない
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await band.find({ type: 'Text', text: /^要対応/ }))?.text).toBe('要対応 1 件: 請求の修正(回答待ち)')
  // 帯は閉じられる。閉じたあとは、要対応の顔ぶれが変わるまで出ない
  await band.press({ key: 'band:close' })
  expect(await band.find({ type: 'Text', text: /^要対応/ })).toBeUndefined()
  await band.unmount()
})

test('プロセスが止まっても記録は残る。同じセッションがまた動き出すと、停止は解ける。/clear では消える', { options: { language: 'ja' } }, async ($, on) => {
  const store = new Map<string, unknown>()
  const { clock } = engine(on, store, '{}')
  const start = { cwd: 'C:/work/claude-tower', surface: 'desktop', isInteractive: true } as const
  const end = { sessionId: 'me', resume: { id: 'me' } }

  await $.session.start(start)
  await $.prompt.submit({ text: '進めて', wait: false, origin: { kind: 'composer' } })
  await $.turn.complete({ answer: '終わりました。', reason: 'answer', durationMs: 10, isAborted: false, turnId: 't1' })
  await $.session.end({ ...end, reason: 'other' })
  const kept = store.get('session:me') as SessionRecord
  expect(kept.endedAt).toBe(1_000_000)
  expect(kept.lastReport).toBe('終わりました。')

  await $.session.start(start)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect((store.get('session:me') as SessionRecord).endedAt).toBe(null)

  await $.session.end({ ...end, reason: 'clear' })
  expect(store.has('session:me')).toBe(false)
})

test('自分のセッションを片付けると確認済みにもなり、ほかのセッションのパネルにも出なくなる', { options: { language: 'ja' } }, async ($, on) => {
  const store = new Map<string, unknown>()
  const { clock } = engine(on, store, '{}')
  await $.session.start({ cwd: 'C:/work/claude-tower', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: '進めて', wait: false, origin: { kind: 'composer' } })
  await $.turn.complete({ answer: '終わりました。', reason: 'answer', durationMs: 10, isAborted: false, turnId: 't1' })
  await $.session.state({ status: 'idle' })
  await clock.advance(3000)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // 自分のパネルでは確認済みなので、片付けられる。ほかのパネルから見ると、まだ未確認
  const mine = store.get('session:me') as SessionRecord
  expect(toSession(mine, readAtFor('me', 'other', store.get('read:me'), 1_010_000), 1_010_000, wordsFor('ja')).status).toBe('COMPLETED')
  await ui.press({ key: 'tidy:me' })
  expect(await ui.find({ type: 'Button', key: 'fold:me' })).toBeUndefined()
  // 片付けたあとは、ほかのパネルから見ても確認済みで、片付いている
  const seen = toSession(mine, readAtFor('me', 'other', store.get('read:me'), 1_010_000), 1_010_000, wordsFor('ja'))
  expect(seen.status).toBe('IDLE')
  expect(isTidied(seen, store.get('tidy:me'))).toBe(true)
  await ui.unmount()
})

test('未確認の応答完了のカードは、片付けるアイコン 1 回で確認済みになって一覧から消える', { options: { language: 'ja' } }, async ($, on) => {
  const store = new Map<string, unknown>(Object.entries({
    'session:done': {
      ...newRecord('done', 1_000_000),
      title: '資料の整理',
      project: 'docs',
      hostId: 'local_done',
      status: 'COMPLETED',
      lastReport: '整理しました。',
      completedAt: 1_000_000,
    },
    'session:asking': {
      ...newRecord('asking', 1_000_000),
      title: '請求の修正',
      project: 'billing',
      hostId: 'local_asking',
      status: 'WAITING_INPUT',
      question: '方針 A で進めますか?',
    },
  }))
  const { clock } = engine(on, store, '{}')
  await $.session.start({ cwd: 'C:/work/claude-tower', surface: 'desktop', isInteractive: true })
  await clock.advance(3000)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // 回答待ちのカードには出ない
  expect(await ui.find({ type: 'Button', key: 'tidy:asking' })).toBeUndefined()
  expect(store.has('read:done')).toBe(false)
  await ui.press({ key: 'tidy:done' })
  expect(typeof store.get('read:done')).toBe('number')
  expect(await ui.find({ type: 'Button', key: 'fold:done' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'fold:asking' })).toBeDefined()
  await ui.unmount()
})

test('自動実行のセッション(claude -p)は、自分の記録を書かない', { options: { language: 'ja' } }, async ($, on) => {
  const headless = { cwd: 'C:/work/run', surface: null, isInteractive: false } as const
  const turn = { answer: '議事録です。', reason: 'answer', durationMs: 10, isAborted: false, turnId: 't1' } as const

  // アプリが単独で起動したもの
  const alone = new Map<string, unknown>()
  const first = engine(on, alone, '{}', {})
  await $.session.start(headless)
  await $.prompt.submit({ text: '議事録を書いて', wait: false, origin: { kind: 'composer' } })
  await $.turn.complete(turn)
  await first.clock.advance(120_000)
  await $.session.end({ sessionId: 'me', resume: { id: 'me' }, reason: 'other' })
  expect([...alone.keys()]).toEqual([])
})

test('Desktop のセッションの中から起動された自動実行は、Desktop の ID を引き継いでいても記録を書かない', { options: { language: 'ja' } }, async ($, on) => {
  const store = new Map<string, unknown>()
  const { clock } = engine(on, store, '{}', { CLAUDE_CODE_HOST_SESSION_ID: 'local_parent', CLAUDE_CODE_SESSION_ID: 'parent' })
  await $.session.start({ cwd: 'C:/work/run', surface: null, isInteractive: false })
  await $.turn.complete({ answer: '議事録です。', reason: 'answer', durationMs: 10, isAborted: false, turnId: 't1' })
  await clock.advance(120_000)
  expect([...store.keys()]).toEqual([])
})

test('Desktop のセッションは、人が入力欄にいないと届いても記録を書く', { options: { language: 'ja' } }, async ($, on) => {
  const store = new Map<string, unknown>()
  const { clock } = engine(on, store, '{}')
  await $.session.start({ cwd: 'C:/work/claude-tower', surface: null, isInteractive: false })
  await clock.settle()
  expect((store.get('session:me') as SessionRecord).hostId).toBe('local_me')
})

test('会話の行の右クリックに「Tower を開く」が出て、選ぶとパネルが開く', { options: { language: 'ja' } }, async ($, on) => {
  const { opened } = engine(on, new Map(), '')
  await $.session.start({ cwd: 'C:/work/claude-tower', surface: 'desktop', isInteractive: true })
  const before = opened.length

  const menu = await $.ui.mount({ plugin: 'tower-pane', surface: 'desktop', component: 'ContextMenu', props: {} })
  expect((await menu.find({ type: 'Button', key: 'menu:open' }))?.props.label).toBe('Tower を開く')
  await menu.press({ key: 'menu:open' })
  expect(opened.slice(before)).toEqual(['tower'])
  await menu.unmount()
})

const JAPANESE = /[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/

test('language が en なら、パネルも帯も、送る文の前置きも、モデルに渡す文も英語', { options: { language: 'en' } }, async ($, on) => {
  const now = 1_000_000
  const other = (id: string, change: Partial<SessionRecord>) => ({
    ...newRecord(id, now),
    title: id,
    project: 'repo',
    hostId: `local_${id}`,
    ...change,
  })
  const store = new Map<string, unknown>(
    [
      other('approval', { status: 'WAITING_APPROVAL', since: now - 15 * 60_000, tool: { name: 'Bash', detail: 'npm test' } }),
      other('asking', {
        status: 'WAITING_INPUT',
        isInferred: true,
        since: now - 12 * 60_000,
        completedAt: now - 12 * 60_000,
        lastReport: 'A long report.\n'.repeat(60),
        question: 'Go with plan A?',
      }),
      other('done-1', { status: 'COMPLETED', completedAt: now }),
      other('done-2', { status: 'COMPLETED', completedAt: now }),
      other('working', { status: 'RUNNING' }),
      other('unnamed', { title: null, project: '' }),
      other('stale', { seenAt: now - 10 * 60_000 }),
    ].map(r => [`session:${r.id}`, r]),
  )
  const { clock, asked, delivered } = engine(
    on,
    store,
    '{"answer": null, "note": null, "deliveries": [{"session_id": "asking", "message": "Go with plan A"}]}',
  )
  // セッションを切り替えるアイコンは、OS が分かるときだけ出る
  on('session.info', () => ({ value: { transcriptPath: '', platform: 'windows' } }))

  await $.session.start({ cwd: 'C:/work/claude-tower', surface: 'desktop', isInteractive: true })
  await $.turn.complete({ answer: '', reason: 'error', durationMs: 10, isAborted: false, turnId: 't1' })
  await clock.advance(3000)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // 閉じているカードも開いて、隠れている文言まで出す
  for (const id of ['done-1', 'done-2', 'working', 'unnamed', 'stale', 'me']) await ui.press({ key: `fold:${id}` })
  const texts = async () => (await ui.findAll({ type: 'Text' })).map(found => found.text)
  const labels = async () => (await ui.findAll({ type: 'Button' })).map(found => found.props.label)

  const shown = await texts()
  for (const heading of ['Needs attention', 'Finished (unread)', 'Sessions', 'Ask across sessions']) expect(shown).toContain(heading)
  for (const status of [
    'Waiting for approval · 15 min',
    'Waiting for answer (guess) · 12 min',
    'Finished',
    'Working',
    'Idle',
    'Disconnected',
    'Error',
  ]) {
    expect(shown).toContain(status)
  }
  expect(shown).toContain('This session')
  expect(shown).toContain('The response ended with an error (no details available)')
  const buttons = await labels()
  for (const label of ['▾ (no name)', 'Switch to session', 'Tidy away', 'Show more', 'Mark as read', 'Mark all as read']) expect(buttons).toContain(label)
  expect(JSON.stringify(await ui.drawn())).not.toMatch(JAPANESE)

  await ui.press({ key: 'read:done-1' })
  expect(await texts()).toContain('Marked as read')

  await ui.input({ key: 'say:tower:0', text: 'Tell asking to go with plan A' })
  await clock.settle()
  expect(asked.length).toBe(1)
  expect(asked[0]).toContain('Do not broadcast to every session')
  expect(asked[0]).not.toMatch(JAPANESE)
  expect(await texts()).toContain('To asking')
  expect(await labels()).toContain('Send this')
  expect(JSON.stringify(await ui.drawn())).not.toMatch(JAPANESE)

  await ui.press({ key: 'order:ok' })
  await clock.settle()
  expect(delivered).toEqual([{ to: 'asking', text: '[User instruction via Claude Tower]\nGo with plan A' }])
  expect(await texts()).toContain('Sent to "asking"')
  expect(JSON.stringify(await ui.drawn())).not.toMatch(JAPANESE)
  await ui.unmount()

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await band.find({ type: 'Text' }))?.text).toBe(
    'Needs attention (2): approval (Waiting for approval · 15 min), asking (Waiting for answer · 12 min)',
  )
  expect((await band.findAll({ type: 'Button' })).map(found => found.props.label)).toEqual(['Open Tower', 'Close'])
  await band.unmount()
})
