// 「まとめて頼む」: 自然言語の指示から、回答と、送信先ごとの文面の案を作る。副作用を持たない。
// モデルに渡す文と、返ってきた案の検証をここに集める。案はユーザーが確認するまで送らない

import type { TowerProposal, TowerSession } from '../types'
import type { Words } from './words'

export const MAX_MESSAGE_CHARS = 4000

const cut = (s: string | null, max: number): string | null =>
  s === null ? null : [...s].length > max ? `${[...s].slice(0, max).join('')}…` : s

/** モデルに渡す 1 通。一覧は切り詰めた要点だけにする */
export function promptFor(sessions: TowerSession[], self: string | null, text: string, w: Words): string {
  const list = sessions.map(s => ({
    session_id: s.id,
    name: s.label,
    project: s.place,
    status: w.status[s.status] ?? w.status.UNKNOWN,
    is_inferred: s.isInferred,
    unread: s.isUnread,
    can_send: s.hostId !== null && s.id !== self,
    last_prompt: cut(s.lastPrompt, 200),
    last_report: cut(s.lastReport, 600),
    question: s.question,
    error: s.error,
  }))

  return [
    w.dataNotice,
    JSON.stringify({ sessions: list }, null, 1),
    w.instructionHeading,
    text,
  ].join('\n\n')
}

const words = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim() !== '' ? cut(v.trim(), max) : null

/** モデルの返事を案にする。宛先は、いま送れるセッションに限る。1 つでも通らなければ案ごと断る */
export function parseProposal(
  reply: string,
  sessions: TowerSession[],
  self: string | null,
  w: Words,
): { isOk: true; proposal: TowerProposal } | { isOk: false; reason: string } {
  const from = reply.indexOf('{')
  const to = reply.lastIndexOf('}')
  let body: Record<string, unknown>
  try {
    body = JSON.parse(reply.slice(from, to + 1)) as Record<string, unknown>
  } catch {
    return { isOk: false, reason: w.unreadableDraft }
  }
  const deliveries: TowerProposal['deliveries'] = []
  for (const d of Array.isArray(body.deliveries) ? (body.deliveries as Record<string, unknown>[]) : []) {
    const target = sessions.find(s => s.id === d.session_id)
    if (target === undefined) return { isOk: false, reason: w.unknownTarget }
    if (target.id === self) return { isOk: false, reason: w.selfTarget }
    if (target.hostId === null) return { isOk: false, reason: w.gone(target.label) }
    if (deliveries.some(x => x.sessionId === target.id)) {
      return { isOk: false, reason: w.repeatedTarget(target.label) }
    }
    const message = typeof d.message === 'string' ? d.message.trim() : ''
    if (message === '') return { isOk: false, reason: w.emptyMessage(target.label) }
    if ([...message].length > MAX_MESSAGE_CHARS) {
      return { isOk: false, reason: w.longMessage(target.label, MAX_MESSAGE_CHARS) }
    }
    deliveries.push({ sessionId: target.id, to: target.label, message })
  }
  const answer = words(body.answer, 6000)
  const note = words(body.note, 1000)
  if (deliveries.length === 0 && answer === null && note === null) {
    return { isOk: false, reason: w.emptyDraft }
  }

  return { isOk: true, proposal: { answer, note, deliveries } }
}
