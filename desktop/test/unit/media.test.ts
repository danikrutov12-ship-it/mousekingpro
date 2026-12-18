import { expect, it, vi } from 'vitest'
import { mediaPathOf } from '../../src/shared/media'

it('адрес фото ведёт к тому же файлу на Linux и Windows', async () => {
  vi.stubGlobal('window', { api: { media: 'abc123' } })
  const { fileUrl } = await import('../../src/renderer/src/lib/format')
  for (const p of ['/home/аня/Мои фото/a #1%.png', 'C:\\Users\\Аня\\Мои фото\\a #1.png']) {
    const u = new URL(fileUrl(p))
    expect([u.protocol, mediaPathOf(u)]).toEqual(['vault:', p.replaceAll('\\', '/')])
  }
  expect(fileUrl('C:\\x\\a.html')).toBe('file:///C%3A/x/a.html'.replace('%3A', ':'))
})
