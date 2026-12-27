import { expect, mock, test } from 'claude-code/testing'

import { newRecord } from '../hooks/record'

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

test('自分の出来事を共有の保存先に書き、別のセッションの記録と並べてパネルに出す', async ($, on) => {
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
  }))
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
  mock.env(on, { CLAUDE_CODE_HOST_SESSION_ID: 'local_me' })
  on('command.register', () => ({ value: { command: 'tower-pane' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'me' }))
  on('session.cwd', () => ({ value: 'C:/work/claude-tower' }))
  on('session.redact', (_, e) => ({ value: e.text }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.model', () => ({ value: 'claude-test' }))
  const asked: string[] = []
  on('model.complete', (_, e) => {
    asked.push(e.prompt)

    return {
      value: {
        isAnswered: true,
        text: '{"answer": "請求の修正に伝えます", "note": null, "deliveries": [{"session_id": "other", "message": "方針 A で進めてください"}]}',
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
  // 自分のセッションは、起きた出来事のとおりに出る: 応答完了で未確認。送信欄は付かない
  // 応答完了は要対応ではないので、閉じたまま出る。開くと、確認済みにできる
  expect((await ui.find({ type: 'Button', key: 'fold:me' }))?.props.label).toBe('▸ claude-tower')
  await ui.press({ key: 'fold:me' })
  expect(await ui.find({ type: 'Button', key: 'read:me' })).toBeDefined()
  expect(await ui.find({ type: 'Input', key: 'say:me:0' })).toBeUndefined()

  // 確認済みにすると、未読ではなくなる。結果のお知らせは、しばらくすると消える
  await ui.press({ key: 'read:me' })
  expect(await ui.find({ type: 'Button', key: 'read:me' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^確認済みにしました$/ }))?.text).toBe('確認済みにしました')
  await clock.advance(6000)
  expect(await ui.find({ type: 'Text', text: /^確認済みにしました$/ })).toBeUndefined()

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
  const band = await $.ui.mount({
    plugin: 'tower-pane',
    component: 'AbovePrompt',
    surface: 'desktop',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 60, scroll: PANE.props.scroll, view: {} },
  })
  expect((await band.find({ type: 'Text', text: /^要対応/ }))?.text).toBe('要対応 1 件: 請求の修正(回答待ち)')
  // 帯は閉じられる。閉じたあとは、要対応の顔ぶれが変わるまで出ない
  await band.press({ key: 'band:close' })
  expect(await band.find({ type: 'Text', text: /^要対応/ })).toBeUndefined()
  await band.unmount()
})
