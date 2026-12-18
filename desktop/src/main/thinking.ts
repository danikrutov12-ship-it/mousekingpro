// Некоторые модели присылают рассуждение прямо в тексте: <think>…</think>. Отделяем его от ответа на лету.
const OPEN = '<think>'
const CLOSE = '</think>'

export class ThinkSplitter {
  private inside = false
  private started = false // тег рассуждения бывает только в начале ответа
  private hold = ''

  push(chunk: string): { text: string; think: string } {
    let s = this.hold + chunk
    this.hold = ''
    let text = ''
    let think = ''
    if (!this.started) {
      const t = s.trimStart()
      if (OPEN.startsWith(t) && t.length < OPEN.length) {
        this.hold = s
        return { text, think }
      }
      this.started = true
      if (t.startsWith(OPEN)) {
        this.inside = true
        s = t.slice(OPEN.length)
      }
    }
    if (this.inside) {
      const end = s.indexOf(CLOSE)
      if (end >= 0) {
        think = s.slice(0, end)
        text = s.slice(end + CLOSE.length).trimStart()
        this.inside = false
      } else {
        // закрывающий тег мог разорваться между кусками
        let keep = 0
        for (let n = Math.min(CLOSE.length - 1, s.length); n > 0; n--) {
          if (CLOSE.startsWith(s.slice(-n))) {
            keep = n
            break
          }
        }
        think = s.slice(0, s.length - keep)
        this.hold = keep ? s.slice(-keep) : ''
      }
    } else text = s
    return { text, think }
  }

  /** Остаток в конце потока. */
  end(): { text: string; think: string } {
    const h = this.hold
    this.hold = ''
    return this.inside ? { text: '', think: h } : { text: h, think: '' }
  }
}
