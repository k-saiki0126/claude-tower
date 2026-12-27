import { expect, test } from 'claude-code/testing'

import type { TowerSession } from '../types'
import { parseProposal, promptFor } from '../hooks/order'
import { newRecord, toSession } from '../hooks/record'

const session = (id: string, change: Partial<TowerSession> = {}): TowerSession => ({
  ...toSession({ ...newRecord(id, 0), hostId: `local_${id}`, title: `${id} の作業` }, 0, 0),
  ...change,
})

const SESSIONS = [session('a'), session('b'), session('me'), session('gone', { hostId: null })]

test('案の宛先は、いま送れる別のセッションに限る', () => {
  const ok = parseProposal(
    '```json\n{"answer": "a に伝えます", "note": null, "deliveries": [{"session_id": "a", "message": " 方針 A で進めてください "}]}\n```',
    SESSIONS,
    'me',
  )
  expect(ok).toEqual({
    isOk: true,
    proposal: {
      answer: 'a に伝えます',
      note: null,
      deliveries: [{ sessionId: 'a', to: 'a の作業', message: '方針 A で進めてください' }],
    },
  })

  const refused = (deliveries: unknown) => parseProposal(JSON.stringify({ answer: 'x', deliveries }), SESSIONS, 'me')
  expect(refused([{ session_id: 'nobody', message: 'x' }]).isOk).toBe(false)
  expect(refused([{ session_id: 'me', message: 'x' }]).isOk).toBe(false)
  expect(refused([{ session_id: 'gone', message: 'x' }]).isOk).toBe(false)
  expect(refused([{ session_id: 'a', message: '  ' }]).isOk).toBe(false)
  expect(refused([{ session_id: 'a', message: 'x'.repeat(4001) }]).isOk).toBe(false)
  // 通らない宛先が 1 つでもあれば、通る宛先も含めて案ごと断る
  expect(refused([{ session_id: 'a', message: 'x' }, { session_id: 'a', message: 'y' }]).isOk).toBe(false)
  expect(refused([{ session_id: 'b', message: 'x' }, { session_id: 'gone', message: 'y' }]).isOk).toBe(false)
})

test('回答だけの案は通り、中身の無い返事と JSON でない返事は断る', () => {
  const answer = parseProposal('{"answer": "承認待ちは 1 件です", "deliveries": []}', SESSIONS, 'me')
  expect(answer.isOk && answer.proposal.deliveries).toEqual([])
  expect(parseProposal('{"answer": null, "note": "", "deliveries": []}', SESSIONS, 'me').isOk).toBe(false)
  expect(parseProposal('すみません、分かりません', SESSIONS, 'me').isOk).toBe(false)
})

test('モデルに渡す一覧は、送れない宛先に印を付け、長い応答を切り詰める', () => {
  const prompt = promptFor(
    [session('a', { lastReport: 'あ'.repeat(5000) }), session('me'), session('gone', { hostId: null })],
    'me',
    '状況を教えて',
  )
  const { sessions } = JSON.parse(prompt.slice(prompt.indexOf('{'), prompt.lastIndexOf('}') + 1)) as {
    sessions: { session_id: string; can_send: boolean; last_report: string | null }[]
  }
  expect(sessions.map(s => [s.session_id, s.can_send])).toEqual([['a', true], ['me', false], ['gone', false]])
  expect([...(sessions[0]?.last_report ?? '')].length).toBe(601)
  expect(prompt.endsWith('ユーザーの指示:\n\n状況を教えて')).toBe(true)
})
