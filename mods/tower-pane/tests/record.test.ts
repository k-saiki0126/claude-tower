import { expect, test } from 'claude-code/testing'

import {
  STALE_MS,
  apply,
  attachedNote,
  bandText,
  canTidy,
  inOrder,
  isTidied,
  isTracked,
  isUnreadDone,
  keepsRecord,
  latestPerHost,
  readAtFor,
  needsAttention,
  bandKey,
  openerFor,
  newRecord,
  offersTidy,
  preview,
  suggestionFrom,
  toSession,
  toolDetail,
  trailingQuestion,
  waitedFor,
} from '../hooks/record'
import { wordsFor } from '../hooks/words'
import type { SessionEvent, SessionRecord } from '../types'

const JA = wordsFor('ja')
const EN = wordsFor('en')

const run = (events: SessionEvent[], from: SessionRecord = newRecord('s1', 0)): SessionRecord =>
  events.reduce((r, ev, i) => apply(r, ev, (i + 1) * 1000, JA), from)

test('指示から応答完了まで: 作業中になり、応答が終わると完了で未読になる', async () => {
  const working = run([{ kind: 'busy' }, { kind: 'prompt', text: '進めて' }])
  expect(working.status).toBe('RUNNING')
  expect(working.lastPrompt).toBe('進めて')

  const done = run([{ kind: 'complete', reason: 'answer', text: '完了しました。' }, { kind: 'idle' }], working)
  expect(done.status).toBe('COMPLETED')
  expect(done.lastReport).toBe('完了しました。')

  const shown = toSession(done, 0, done.seenAt, JA)
  expect(shown.status).toBe('COMPLETED')
  expect(shown.isUnread).toBe(true)
  // 確認済みにしたあとは未読ではない。読む応答はもう無いので、待機中と出す
  const read = toSession(done, done.seenAt, done.seenAt, JA)
  expect(read.isUnread).toBe(false)
  expect(read.status).toBe('IDLE')
  expect(read.lastReport).toBe('完了しました。')
})

test('自分のセッションの応答は、いつも確認済み。ほかのセッションは、確認済みにした時刻から', async () => {
  const done = run([{ kind: 'prompt', text: 'x' }, { kind: 'complete', reason: 'answer', text: '済み。' }, { kind: 'idle' }])
  const now = done.seenAt + 1000
  expect(toSession(done, readAtFor('s1', 's1', undefined, now), now, JA).status).toBe('IDLE')
  expect(toSession(done, readAtFor('s1', 'other', undefined, now), now, JA).status).toBe('COMPLETED')
  expect(readAtFor('s1', null, 500, now)).toBe(500)
  // 保存先に数でないものが入っていたら、未確認として扱う
  expect(readAtFor('s1', null, 'x', now)).toBe(0)
})

test('片付けるアイコンは、未確認の応答完了にも出る。要対応と作業中には出ない', async () => {
  const done = run([{ kind: 'prompt', text: 'x' }, { kind: 'complete', reason: 'answer', text: '済み。' }, { kind: 'idle' }])
  const at = done.seenAt
  const unread = toSession(done, 0, at, JA)
  expect(unread.status).toBe('COMPLETED')
  expect(offersTidy(unread)).toBe(true)
  expect(offersTidy(toSession(done, at, at, JA))).toBe(true)
  // 質問で終わった未確認の応答は回答待ち。読まずに隠せない
  const asking = run([{ kind: 'prompt', text: 'x' }, { kind: 'complete', reason: 'answer', text: '進めますか?' }, { kind: 'idle' }])
  expect(offersTidy(toSession(asking, 0, asking.seenAt, JA))).toBe(false)
  for (const status of ['RUNNING', 'WAITING_APPROVAL', 'WAITING_INPUT', 'ERROR'] as const) {
    expect(offersTidy({ status, isUnread: true })).toBe(false)
  }
})

test('自動実行のセッションは一覧に載せない。Desktop の ID を親から引き継いだだけのものも載せない', async () => {
  const headless = { isInteractive: false, id: 'child', hostId: null, parentId: null }
  // アプリが単独で起動した claude -p
  expect(isTracked(headless)).toBe(false)
  // Desktop のセッションの中から起動された claude -p。親の ID を環境変数ごと引き継ぐ
  expect(isTracked({ ...headless, hostId: 'local_1', parentId: 'parent' })).toBe(false)
  // Desktop のセッション自身。親のセッション ID は無いか、自分の ID
  expect(isTracked({ ...headless, id: 'me', hostId: 'local_1' })).toBe(true)
  expect(isTracked({ ...headless, id: 'me', hostId: 'local_1', parentId: 'me' })).toBe(true)
  // ターミナルで人が開いたセッション
  expect(isTracked({ ...headless, isInteractive: true })).toBe(true)
  expect(isTracked({ ...headless, isInteractive: true, hostId: 'local_1', parentId: 'parent' })).toBe(true)
})

test('片付けられるのは待機中と切断だけ。片付けたあとに動きがあると、また出る', async () => {
  const done = run([{ kind: 'prompt', text: 'x' }, { kind: 'complete', reason: 'answer', text: '済み。' }, { kind: 'idle' }])
  const at = done.seenAt
  const unread = toSession(done, 0, at, JA)
  const read = toSession(done, at, at, JA)
  expect(canTidy(unread)).toBe(false)
  expect(canTidy(read)).toBe(true)
  expect(canTidy(toSession(done, 0, at + STALE_MS + 1, JA))).toBe(true)
  for (const status of ['RUNNING', 'WAITING_APPROVAL', 'WAITING_INPUT', 'ERROR']) expect(canTidy({ status })).toBe(false)

  expect(isTidied(read, undefined)).toBe(false)
  expect(isTidied(read, at + 5000)).toBe(true)
  // 未読のうちは、片付けた印が残っていても隠さない
  expect(isTidied(unread, at + 5000)).toBe(false)

  // 次の指示で作業中になれば出る。その応答を読んで待機中に戻っても、前の片付けは効かない
  const working = apply(done, { kind: 'prompt', text: '次' }, at + 10_000, JA)
  expect(isTidied(toSession(working, at, at + 10_000, JA), at + 5000)).toBe(false)
  const again = apply(apply(working, { kind: 'complete', reason: 'answer', text: '済み。' }, at + 20_000, JA), { kind: 'idle' }, at + 21_000, JA)
  const readAgain = toSession(again, at + 30_000, at + 30_000, JA)
  expect(readAgain.status).toBe('IDLE')
  expect(isTidied(readAgain, at + 5000)).toBe(false)
  expect(isTidied(readAgain, at + 40_000)).toBe(true)
})

test('許可の確認は承認待ち、入力待ちは回答待ち。再開すると作業中に戻り、質問は消える', async () => {
  const approval = run([{ kind: 'prompt', text: 'x' }, { kind: 'waiting', waitingFor: 'permission prompt' }])
  expect(approval.status).toBe('WAITING_APPROVAL')

  const asking = run([
    { kind: 'prompt', text: 'x' },
    { kind: 'ask', question: 'どちらにしますか?' },
    { kind: 'waiting', waitingFor: 'input needed' },
  ])
  expect(asking.status).toBe('WAITING_INPUT')
  expect(toSession(asking, 0, asking.seenAt, JA).question).toBe('どちらにしますか?')
  expect(toSession(asking, 0, asking.seenAt, JA).isInferred).toBe(false)

  const resumed = run([{ kind: 'busy' }], asking)
  expect(resumed.status).toBe('RUNNING')
  expect(resumed.question).toBe(null)
})

test('質問で終わった応答は回答待ち(推定)。読んで答えないと決めたら待機中として出す', async () => {
  const r = run([
    { kind: 'prompt', text: 'x' },
    { kind: 'complete', reason: 'answer', text: '2 案あります。\n\nどちらで進めますか?' },
    { kind: 'idle' },
  ])
  expect(r.status).toBe('WAITING_INPUT')
  expect(r.isInferred).toBe(true)

  const unread = toSession(r, 0, r.seenAt, JA)
  expect(unread.status).toBe('WAITING_INPUT')
  expect(unread.question).toBe('どちらで進めますか?')
  const read = toSession(r, r.seenAt, r.seenAt, JA)
  expect(read.status).toBe('IDLE')
  expect(read.question).toBe(null)
})

test('「次の一手」の質問と候補は、応答が終わってから出る。次の指示で消える', async () => {
  const during = run([
    { kind: 'prompt', text: 'x' },
    { kind: 'suggest', ask: 'コミットしますか?', replies: ['する', 'しない'] },
  ])
  expect(toSession(during, 0, during.seenAt, JA).replies).toEqual([])

  const ended = run([{ kind: 'complete', reason: 'answer', text: '直しました。' }, { kind: 'idle' }], during)
  const shown = toSession(ended, 0, ended.seenAt, JA)
  expect(shown.status).toBe('WAITING_INPUT')
  expect(shown.isInferred).toBe(false)
  expect(shown.question).toBe('コミットしますか?')
  expect(shown.replies).toEqual(['する', 'しない'])

  const next = run([{ kind: 'prompt', text: 'する' }], ended)
  expect(next.suggestion).toBe(null)
  expect(next.question).toBe(null)
})

test('エラーで終わった応答はエラー。止められたターンは応答として扱わない', async () => {
  const failed = run([{ kind: 'prompt', text: 'x' }, { kind: 'complete', reason: 'error', text: '' }])
  expect(failed.status).toBe('ERROR')
  expect(failed.error).toBe('応答がエラーで終了しました(詳細は取得できません)')

  const stopped = run([{ kind: 'prompt', text: 'x' }, { kind: 'complete', reason: 'aborted', text: '' }, { kind: 'idle' }])
  expect(stopped.status).toBe('IDLE')
  expect(stopped.completedAt).toBe(null)
})

test('応答の完了を経ずに手が空いたら待機に戻す。完了のあとの待機は完了のまま', async () => {
  expect(run([{ kind: 'busy' }, { kind: 'idle' }]).status).toBe('IDLE')
  expect(
    run([{ kind: 'prompt', text: 'x' }, { kind: 'complete', reason: 'answer', text: '終わり。' }, { kind: 'idle' }]).status,
  ).toBe('COMPLETED')
})

test('応答が終わっても裏のエージェントが動いているあいだは作業中と出し、手が空いたら応答完了にする', async () => {
  // 応答は終わったが、手が空いた知らせ(idle)はまだ来ていない
  const answered = run([{ kind: 'busy' }, { kind: 'prompt', text: '進めて' }, { kind: 'complete', reason: 'answer', text: '任せました。' }])
  const during = toSession(answered, 0, answered.seenAt, JA)
  expect(during.status).toBe('RUNNING')
  expect(during.activity).toBe('裏で作業中')
  expect(during.lastReport).toBe('任せました。')
  expect(isUnreadDone(during)).toBe(false)
  expect(toSession(answered, 0, answered.seenAt, EN).activity).toBe('Working in the background')
  // 応答を読んだあとも、裏で動いているあいだは作業中
  expect(toSession(answered, answered.seenAt, answered.seenAt, JA).status).toBe('RUNNING')

  const rested = run([{ kind: 'idle' }], answered)
  const after = toSession(rested, 0, rested.seenAt, JA)
  expect(after.status).toBe('COMPLETED')
  expect(isUnreadDone(after)).toBe(true)

  // ユーザーの対応が要る状態は、裏で動いていてもそのまま出す
  const asking = run([{ kind: 'busy' }, { kind: 'prompt', text: 'x' }, { kind: 'complete', reason: 'answer', text: 'どちらにしますか?' }])
  expect(toSession(asking, 0, asking.seenAt, JA).status).toBe('WAITING_INPUT')
  const failed = run([{ kind: 'busy' }, { kind: 'prompt', text: 'x' }, { kind: 'complete', reason: 'error', text: '' }])
  expect(toSession(failed, 0, failed.seenAt, JA).status).toBe('ERROR')

  // 古い版の mod が書いた記録には印が無い。応答完了のまま出す
  const { isBusy: _, ...old } = answered
  expect(toSession(old, 0, answered.seenAt, JA).status).toBe('COMPLETED')
})

test('裏方の道具は直前のツールに出さず、MCP のツールは読みやすい名前で出す', async () => {
  const at = (events: SessionEvent[]) => {
    const r = run([{ kind: 'prompt', text: 'x' }, ...events])

    return toSession(r, 0, r.seenAt, JA).activity
  }
  // タスク一覧の更新は、その前のツールを消さない
  expect(
    at([
      { kind: 'tool', name: 'Bash', detail: 'npm test' },
      { kind: 'tool', name: 'mcp__ccd_turn__update_plan', detail: null },
    ]),
  ).toBe('Bash: npm test')
  expect(at([{ kind: 'tool', name: 'mcp__ccd_turn__update_plan', detail: null }])).toBe(null)
  expect(at([{ kind: 'tool', name: 'mcp__github__create_issue', detail: null }])).toBe('create_issue (github)')
  expect(at([{ kind: 'tool', name: 'mcp__plugin_slack_slack__slack_read_channel', detail: 'general' }])).toBe(
    'slack_read_channel (plugin_slack_slack): general',
  )
  // 名前の無いサーバ(ID)は出さない
  expect(at([{ kind: 'tool', name: 'mcp__86889949-9559-49ea-81c4-05fb66fb273d__search_files', detail: null }])).toBe(
    'search_files',
  )
})

test('生存の印が古いセッションは切断として出し、送信先にしない', async () => {
  const r = { ...run([{ kind: 'prompt', text: 'x' }]), hostId: 'local_1' }
  const fresh = toSession(r, 0, r.seenAt + STALE_MS, JA)
  expect(fresh.status).toBe('RUNNING')
  expect(fresh.hostId).toBe('local_1')

  const stale = toSession(r, 0, r.seenAt + STALE_MS + 1, JA)
  expect(stale.status).toBe('DISCONNECTED')
  expect(stale.hostId).toBe(null)
})

test('プロセスが止まったセッションは、記録を残して停止中と出す。未確認の応答は読めるまま、送信先にはしない', async () => {
  const done = { ...run([{ kind: 'prompt', text: 'x' }, { kind: 'complete', reason: 'answer', text: '終わりました。' }, { kind: 'idle' }]), hostId: 'local_1' }
  const ended = apply(done, { kind: 'end' }, 10_000, JA)
  // 生存の印が途絶えても、切断にはしない。未確認のあいだは応答完了のまま
  const unread = toSession(ended, 0, 10_000 + STALE_MS * 3, JA)
  expect(unread.status).toBe('COMPLETED')
  expect(unread.isUnread).toBe(true)
  expect(unread.lastReport).toBe('終わりました。')
  // 送れないが、切り替えて開くことはできる
  expect(unread.hostId).toBe(null)
  expect(unread.openId).toBe('local_1')
  // 読んだあとは停止中。片付けられる
  const read = toSession(ended, ended.completedAt ?? 0, 10_000 + STALE_MS * 3, JA)
  expect(read.status).toBe('STOPPED')
  expect(canTidy(read)).toBe(true)

  // 途中だった作業と承認待ちは、プロセスと一緒に終わる
  const working = apply(run([{ kind: 'prompt', text: 'x' }, { kind: 'waiting', waitingFor: 'permission prompt' }]), { kind: 'end' }, 10_000, JA)
  expect(toSession(working, 0, 10_000, JA).status).toBe('STOPPED')
  // 質問は残すが、返事の候補は出さない
  const asking = run([
    { kind: 'prompt', text: 'x' },
    { kind: 'suggest', ask: '進めますか?', replies: ['進める'] },
    { kind: 'complete', reason: 'answer', text: '案です。' },
    { kind: 'end' },
  ])
  const shown = toSession(asking, 0, 10_000, JA)
  expect(shown.status).toBe('WAITING_INPUT')
  expect(shown.question).toBe('進めますか?')
  expect(shown.replies).toEqual([])

  // 会話が別の ID に移るときと、mod が外されるときは、記録を残さない
  expect(['other', 'prompt_input_exit', 'logout'].map(keepsRecord)).toEqual([true, true, true])
  expect(['clear', 'resume', 'unload'].map(keepsRecord)).toEqual([false, false, false])
})

test('生存の印は状態を変えない。長い文は切り詰める', async () => {
  const waiting = run([{ kind: 'prompt', text: 'あ'.repeat(3000) }, { kind: 'waiting', waitingFor: 'input needed' }])
  const beaten = apply(waiting, { kind: 'beat' }, 99_000, JA)
  expect(beaten.status).toBe('WAITING_INPUT')
  expect(beaten.seenAt).toBe(99_000)
  expect([...(beaten.lastPrompt ?? '')].length).toBe(2001)
})

test('文末の質問の推定と、「次の一手」の候補の取り出し', async () => {
  expect(trailingQuestion('終わりました。')).toBe(null)
  expect(trailingQuestion('- 進めてよいですか?')).toBe('進めてよいですか?')
  expect(trailingQuestion('**方針 A でよいですか?**')).toBe('方針 A でよいですか?**')
  expect(trailingQuestion('どうしますか。\n\n補足です。\n以上です。')).toBe(null)

  expect(suggestionFrom({ ask: ' ' })).toBe(null)
  // アプリ側の操作(コミットなど)は、文言を送っても同じことは起きないので候補にしない
  expect(
    suggestionFrom({ ask: '次は?', actions: [{ label: 'コミット', action: 'commit' }, { label: '直す' }] }),
  ).toEqual({ ask: '次は?', replies: ['直す'] })
})

test('直前に呼んだツールは、作業中と承認待ちのときだけ出て、ターンが終わると消える', () => {
  const calling = run([
    { kind: 'prompt', text: 'テストして' },
    { kind: 'tool', name: 'Read', detail: 'src/a.ts' },
    { kind: 'tool', name: 'Bash', detail: 'npm test' },
  ])
  expect(toSession(calling, 0, calling.seenAt, JA).activity).toBe('Bash: npm test')
  expect(toSession(calling, 0, calling.seenAt, JA).approval).toBeNull()

  const blocked = run([{ kind: 'waiting', waitingFor: 'permission prompt' }], calling)
  expect(toSession(blocked, 0, blocked.seenAt, JA).approval).toBe('Bash: npm test')
  expect(toSession(blocked, 0, blocked.seenAt, JA).activity).toBeNull()

  // 対象を拾えないツールは、名前だけ
  const bare = run([{ kind: 'tool', name: 'mcp__x__y', detail: null }], calling)
  expect(toSession(bare, 0, bare.seenAt, JA).activity).toBe('y (x)')

  const done = run([{ kind: 'complete', reason: 'answer', text: '通りました。' }], blocked)
  expect(done.tool).toBeNull()
  // 次の指示でも、前のターンのツールは出ない
  expect(run([{ kind: 'prompt', text: '次' }], calling).tool).toBeNull()
})

test('ツールの対象は 1 つだけ拾い、複数行のコマンドは 1 行目だけにする', () => {
  expect(toolDetail({ tool: 'Bash', command: '  npm test\nrm -rf x', description: 'テスト' })).toBe('npm test')
  expect(toolDetail({ tool: 'Edit', file_path: 'src/a.ts', old_string: 'secret' })).toBe('src/a.ts')
  expect(toolDetail({ tool: 'Grep', pattern: 'TODO' })).toBe('TODO')
  expect(toolDetail({ tool: 'mcp__x__y', payload: { a: 1 } })).toBeNull()
})

test('待たせている時間は、状態が変わった時から数え、要対応のときだけ出す', () => {
  const waiting = run([
    { kind: 'prompt', text: '直して' },
    { kind: 'waiting', waitingFor: 'input needed' },
    { kind: 'beat' },
    { kind: 'tool', name: 'Bash', detail: null },
  ])
  // 待ちになったのは 2 つ目の出来事(2000)。生存の印やツールの記録では数え直さない
  expect(waiting.since).toBe(2000)
  expect(toSession(waiting, 0, 2000 + 59_000, JA).waited).toBeNull()
  expect(toSession(waiting, 0, 2000 + 4 * 60_000, JA).waited).toBe('4 分')
  expect(waitedFor(12 * 60_000, JA)).toBe('12 分')
  expect(waitedFor(65 * 60_000, JA)).toBe('1 時間 5 分')
  expect(waitedFor(120 * 60_000, JA)).toBe('2 時間')

  // 応答が終わるたびに数え直す
  const first = run([{ kind: 'prompt', text: 'a' }, { kind: 'complete', reason: 'answer', text: '済み。' }])
  const second = apply(apply(first, { kind: 'prompt', text: 'b' }, 10_000, JA), { kind: 'complete', reason: 'answer', text: '済み。' }, 20_000, JA)
  expect(second.since).toBe(second.completedAt)
  expect(second.since > first.since).toBe(true)

  // 作業中は、要対応ではないので出さない
  const working = run([{ kind: 'prompt', text: 'c' }])
  expect(toSession(working, 0, working.seenAt + 30 * 60_000 - 1, JA).waited).toBeNull()
  // 古い版の mod が書いた記録(since が無い)でも落ちない
  const legacy = { ...second, since: undefined } as unknown as SessionRecord
  expect(toSession(legacy, 0, second.seenAt, JA).since).toBe(second.completedAt)
})

test('並び順と帯: 要対応を長く待たせている順に並べ、自分のセッションは帯に数えない', () => {
  const at = 100 * 60_000
  const make = (id: string, events: SessionEvent[], startedAt: number) =>
    toSession(
      // 最後に生存の印を付ける(印が古いと切断として出るため)
      apply(
        events.reduce<SessionRecord>((r, ev, i) => apply(r, ev, startedAt + i, JA), {
          ...newRecord(id, startedAt),
          title: id,
          hostId: id,
        }),
        { kind: 'beat' },
        at,
        JA,
      ),
      0,
      at,
      JA,
    )
  const sessions = [
    make('working', [{ kind: 'prompt', text: 'x' }], at - 1000),
    make('recent', [{ kind: 'prompt', text: 'x' }, { kind: 'waiting', waitingFor: 'input needed' }], at - 2 * 60_000),
    make('oldest', [{ kind: 'prompt', text: 'x' }, { kind: 'waiting', waitingFor: 'permission prompt' }], at - 30 * 60_000),
    make('me', [{ kind: 'prompt', text: 'x' }, { kind: 'complete', reason: 'error', text: '' }], at - 50 * 60_000),
  ]
  expect(inOrder(sessions).map(s => s.id)).toEqual(['me', 'oldest', 'recent', 'working'])

  expect(bandText(sessions, 'me', JA)).toBe('要対応 2 件: oldest(承認待ち・29 分)、recent(回答待ち・1 分)')
  // 要対応がほかに無ければ、帯は出さない
  expect(bandText(sessions.filter(s => s.id === 'me' || s.id === 'working'), 'me', JA)).toBeNull()
  // 帯の印は、要対応の顔ぶれで決まる。自分は入らず、顔ぶれが変わると印も変わる
  expect(bandKey(sessions, 'me')).toBe(bandKey([...sessions].reverse(), 'me'))
  expect(bandKey(sessions, 'me')).not.toBe(bandKey(sessions.filter(s => s.id !== 'oldest'), 'me'))
  expect(bandKey(sessions.filter(s => s.id === 'me'), 'me')).toBe('')
})

test('応答完了は要対応に数えない: 要対応のあとに並び、帯には出ない', () => {
  const at = 100 * 60_000
  const make = (id: string, events: SessionEvent[], startedAt: number) =>
    toSession(
      apply(
        events.reduce<SessionRecord>((r, ev, i) => apply(r, ev, startedAt + i, JA), { ...newRecord(id, startedAt), title: id }),
        { kind: 'beat' },
        at,
        JA,
      ),
      0,
      at,
      JA,
    )
  const done = (id: string, startedAt: number) =>
    make(id, [{ kind: 'prompt', text: 'x' }, { kind: 'complete', reason: 'answer', text: '済み。' }, { kind: 'idle' }], startedAt)
  const sessions = [
    done('done-old', at - 40 * 60_000),
    make('working', [{ kind: 'prompt', text: 'x' }], at - 1000),
    done('done-new', at - 3 * 60_000),
    make('asking', [{ kind: 'prompt', text: 'x' }, { kind: 'waiting', waitingFor: 'input needed' }], at - 60_000),
  ]
  // 40 分前に終わった応答より、1 分前からの回答待ちが先
  expect(inOrder(sessions).map(s => s.id)).toEqual(['asking', 'done-new', 'done-old', 'working'])
  expect(sessions.filter(needsAttention).map(s => s.id)).toEqual(['asking'])
  expect(sessions.filter(isUnreadDone).map(s => s.id)).toEqual(['done-old', 'done-new'])
  // 終わってからの時間は出す
  expect(sessions[0]?.waited).toBe('39 分')
  expect(bandText(sessions.filter(s => s.id !== 'asking'), null, JA)).toBeNull()
})

test('長い応答は冒頭だけにし、行の途中では切らない。文の無い指示は出さない', () => {
  expect(preview('短い応答です。')).toEqual({ text: '短い応答です。', isCut: false })

  const long = ['結論です。', '', '## 詳細', ...Array.from({ length: 40 }, (_, i) => `- 項目 ${i} の説明を書きます`)].join('\n')
  const head = preview(long, 60)
  expect(head.isCut).toBe(true)
  expect(head.text.startsWith('結論です。\n\n## 詳細\n- 項目 0 の説明を書きます')).toBe(true)
  expect(head.text.endsWith('の説明を書きます\n\n…')).toBe(true)
  // 1 行だけの長い応答は、文字数で切る
  expect([...preview('あ'.repeat(1000), 100).text].length).toBe(101)

  // 文も添付も無い指示は出さない。画像を貼ったときは、貼ったことだけを出す
  expect(run([{ kind: 'prompt', text: '  ' }]).lastPrompt).toBeNull()
  expect(run([{ kind: 'prompt', text: '', attached: ['image'] }]).lastPrompt).toBe('(画像 1 枚)')
  expect(run([{ kind: 'prompt', text: 'これ見て', attached: ['image', 'document', 'image'] }]).lastPrompt).toBe(
    'これ見て\n(画像 2 枚、ファイル 1 件)',
  )
})

test('新しい指示を送ると、前の応答は消える', () => {
  const done = run([{ kind: 'prompt', text: 'x' }, { kind: 'complete', reason: 'answer', text: '終わりました。' }])
  expect(done.lastReport).toBe('終わりました。')
  expect(run([{ kind: 'prompt', text: '次' }], done).lastReport).toBeNull()
})

test('セッションを切り替えるリンクは、OS ごとの開き方で開く。分からない OS では開かない', () => {
  expect(openerFor('windows', 'claude://x')).toEqual(['rundll32.exe', 'url.dll,FileProtocolHandler', 'claude://x'])
  expect(openerFor('macos', 'claude://x')).toEqual(['open', 'claude://x'])
  expect(openerFor('linux', 'claude://x')).toEqual(['xdg-open', 'claude://x'])
  expect(openerFor('wsl', 'claude://x')).toBeNull()
  expect(openerFor(undefined, 'claude://x')).toBeNull()
})

test('英語: 待たせている時間、貼ったものの印、帯、記録に書くエラーの既定文', () => {
  expect(waitedFor(59_000, EN)).toBeNull()
  expect(waitedFor(12 * 60_000, EN)).toBe('12 min')
  expect(waitedFor(65 * 60_000, EN)).toBe('1 h 5 min')
  expect(waitedFor(120 * 60_000, EN)).toBe('2 h')

  expect(attachedNote([], EN)).toBeNull()
  expect(attachedNote(['image'], EN)).toBe('(1 image)')
  expect(attachedNote(['image', 'document', 'image', 'video'], EN)).toBe('(2 images, 1 file, 1 attachment)')

  const failed = apply(newRecord('s1', 0), { kind: 'complete', reason: 'error', text: '' }, 0, EN)
  expect(failed.error).toBe('The response ended with an error (no details available)')

  const waiting = (id: string, waitingFor: string, at: number) =>
    toSession({ ...apply(newRecord(id, 0), { kind: 'waiting', waitingFor }, at, EN), title: id, seenAt: 60 * 60_000 }, 0, 60 * 60_000, EN)
  const sessions = [
    waiting('billing', 'permission prompt', 31 * 60_000),
    waiting('docs', 'input needed', 59 * 60_000 + 30_000),
    waiting('me', 'input needed', 0),
  ]
  expect(bandText(sessions, 'me', EN)).toBe('Needs attention (2): billing (Waiting for approval · 29 min), docs (Waiting for answer)')
  // 名前を出すのは 3 件まで
  const many = ['a', 'b', 'c', 'd'].map((id, i) => waiting(id, 'input needed', (50 + i) * 60_000))
  expect(bandText(many, null, EN)).toBe(
    'Needs attention (4): a (Waiting for answer · 10 min), b (Waiting for answer · 9 min), c (Waiting for answer · 8 min), and more',
  )
})

test('同じ Claude Desktop のセッションの、前のプロセスの記録は出さない', async () => {
  const now = 10 * 60 * 60_000
  const at = (id: string, hostId: string | null, seenAt: number, endedAt: number | null): SessionRecord => ({
    ...newRecord(id, seenAt),
    hostId,
    endedAt,
  })
  // プロセスが動き直すたびに ID が変わる。前のプロセスの記録は、止まったものとして残っている
  const first = at('p1', 'local_a', now - 200 * 60_000, now - 200 * 60_000)
  const second = at('p2', 'local_a', now - 40 * 60_000, now - 40 * 60_000)
  const live = at('p3', 'local_a', now, null)
  const other = at('q1', 'local_b', now - 60 * 60_000, now - 60 * 60_000)
  expect(latestPerHost([first, second, live, other], now).map(r => r.id)).toEqual(['p3', 'q1'])
  // いまのプロセスも止まったら、最後のものだけを残す
  expect(latestPerHost([first, second], now).map(r => r.id)).toEqual(['p2'])
  // 生存の印が途絶えた前のプロセス(終了の知らせが無かった)も、新しいものがあれば出さない
  const lost = at('p0', 'local_a', now - STALE_MS - 1, null)
  expect(latestPerHost([lost, live], now).map(r => r.id)).toEqual(['p3'])
  // 動いているもの同士は、同じ印でも両方出す。印の無いもの(端末版)はまとめない
  const twin = at('p4', 'local_a', now - 1000, null)
  expect(latestPerHost([twin, live], now).map(r => r.id)).toEqual(['p4', 'p3'])
  expect(latestPerHost([at('t1', null, now - 60_000, now - 60_000), at('t2', null, now, null)], now).map(r => r.id)).toEqual(['t1', 't2'])
})
