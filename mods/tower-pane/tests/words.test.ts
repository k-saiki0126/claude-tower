import { expect, test } from 'claude-code/testing'

import { langFor } from '../hooks/words'

test('画面の言語: 設定で選んだ言語が優先。auto はロケールで決め、日本語でも取得できないときは英語', () => {
  expect(langFor('ja', 'en-US')).toBe('ja')
  expect(langFor('en', 'ja-JP')).toBe('en')

  expect(langFor('auto', 'ja-JP')).toBe('ja')
  expect(langFor('auto', 'ja')).toBe('ja')
  expect(langFor('auto', 'en-US')).toBe('en')
  expect(langFor('auto', 'de-DE')).toBe('en')
  expect(langFor('auto', undefined)).toBe('en')

  // 知らない値と、値の無い設定は auto と同じ
  expect(langFor('fr', 'ja-JP')).toBe('ja')
  expect(langFor(undefined, 'en-US')).toBe('en')
})
