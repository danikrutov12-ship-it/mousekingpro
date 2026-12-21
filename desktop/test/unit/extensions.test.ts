import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('page.js у расширений для Chrome и Firefox одинаковый', () => {
  expect(readFileSync('chrome-extension/page.js', 'utf-8')).toBe(readFileSync('firefox-extension/page.js', 'utf-8'))
  const v = (d: string) => JSON.parse(readFileSync(`${d}/manifest.json`, 'utf-8')).version
  expect(v('chrome-extension')).toBe(v('firefox-extension'))
})
