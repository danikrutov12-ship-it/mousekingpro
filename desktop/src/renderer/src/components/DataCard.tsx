// Таблица или график в ленте (инструмент show_data): подсказки, переключение «график / таблица», сохранение в Excel.
import { BarChart3, Download, Table2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { DataView } from '@shared/types'
import { toast } from '../lib/actions'
import { api } from '../lib/api'
import { baseName } from '../lib/format'

type Cell = string | number | null
const nf = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 })
const full = (v: Cell, unit?: string) => (v == null ? '—' : typeof v === 'number' ? nf.format(v) + (unit ? ' ' + unit : '') : v)
const short = (v: number) => {
  const a = Math.abs(v)
  if (a >= 1e9) return nf.format(+(v / 1e9).toFixed(1)) + ' млрд'
  if (a >= 1e6) return nf.format(+(v / 1e6).toFixed(1)) + ' млн'
  if (a >= 1e4) return nf.format(+(v / 1e3).toFixed(1)) + ' тыс'
  return nf.format(v)
}
const color = (i: number) => `var(--s${i + 1})`

/** Ровные деления оси, накрывающие данные. */
function ticks(min: number, max: number, want: number): number[] {
  if (min === max) {
    max += Math.abs(max) || 1
  }
  const raw = (max - min) / want
  const p = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((k) => k * p).find((s) => s >= raw * 0.999) || 10 * p
  const out: number[] = []
  for (let v = Math.floor(min / step + 1e-9) * step; ; v += step) {
    out.push(+v.toPrecision(12))
    if (v >= max - step * 1e-9) break
  }
  return out
}

const isDate = (v: Cell) => typeof v === 'string' && /^\d{4}-\d{2}(-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?)?$/.test(v)
const time = (v: string) => Date.parse(v.length === 7 ? v + '-01' : v.replace(' ', 'T'))
const dateLabel = (v: string) => {
  const d = new Date(time(v))
  return v.length === 7 ? d.toLocaleDateString('ru-RU', { month: 'short', year: '2-digit' }).replace(/\s*г\.$/, '') : d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })
}
const label = (v: Cell) => (v == null ? '—' : isDate(v) ? dateLabel(v as string) : typeof v === 'number' ? String(v) : v)

interface Tip { x: number; y: number; title: string; rows: { i: number; name: string; value: string }[] }

function Chart({ d, width }: { d: DataView; width: number }) {
  const [hover, setHover] = useState<number | null>(null)
  const xi = d.columns.indexOf(d.x!)
  const ys = d.y!.map((name) => ({ name, i: d.columns.indexOf(name) }))
  const num = (v: Cell) => (typeof v === 'number' ? v : null)
  const rows = useMemo(() => {
    if (d.view === 'bar') return d.rows
    const key = (v: Cell) => (typeof v === 'number' ? v : isDate(v) ? time(v as string) : NaN)
    return d.rows.every((r) => Number.isFinite(key(r[xi]))) ? [...d.rows].sort((a, b) => key(a[xi]) - key(b[xi])) : d.rows
  }, [d, xi])
  const values = rows.flatMap((r) => ys.map((y) => num(r[y.i]))).filter((v): v is number => v != null)
  const lo = Math.min(...values)
  const hi = Math.max(...values)
  const name = (n: string) => (d.y!.length > 1 ? n : d.y![0])
  const tipRows = (r: Cell[]) => ys.map((y, i) => ({ i, name: name(y.name), value: full(r[y.i], d.unit) }))
  const widest = Math.max(...rows.map((r) => label(r[xi]).length))
  const band0 = (width - 64) / rows.length
  const horizontal = d.view === 'bar' && (widest * 6.6 > band0 - 6)
  let tip: Tip | null = null

  if (horizontal) {
    const left = Math.min(width * 0.36, widest * 7.6 + 14)
    const bar = Math.min(20, ys.length > 1 ? 12 : 20)
    const band = ys.length * (bar + 2) + 12
    const t = ticks(Math.min(0, lo), Math.max(0, hi), Math.max(2, Math.floor(width / 140)))
    const right = 62
    const sx = (v: number) => left + ((v - t[0]) / (t[t.length - 1] - t[0])) * (width - left - right)
    const height = rows.length * band + 26
    const cut = Math.floor((left - 12) / 7.4)
    if (hover != null) tip = { x: Math.min(width - 190, sx(Math.max(0, num(rows[hover][ys[0].i]) || 0)) + 72), y: Math.min(hover * band, height - 60), title: label(rows[hover][xi]), rows: tipRows(rows[hover]) }
    return (
      <Plot tip={tip} height={height} width={width} onLeave={() => setHover(null)} title={d.title}>
        {t.map((v) => <g key={v}><line className={v === 0 ? 'axis' : 'grid'} x1={sx(v)} x2={sx(v)} y1={0} y2={height - 22} /><text className="tick" x={sx(v)} y={height - 6} textAnchor="middle">{short(v)}</text></g>)}
        {rows.map((r, k) => (
          <g key={k} className={hover != null && hover !== k ? 'dim' : ''} onPointerEnter={() => setHover(k)}>
            <rect x={0} y={k * band} width={width} height={band} fill="transparent" />
            <text className="cat" x={left - 10} y={k * band + band / 2} textAnchor="end" dominantBaseline="central">{label(r[xi]).length > cut ? label(r[xi]).slice(0, cut - 1) + '…' : label(r[xi])}</text>
            {ys.map((y, i) => {
              const v = num(r[y.i])
              if (v == null) return null
              const top = k * band + 6 + i * (bar + 2)
              return (
                <g key={i}>
                  <path d={hbar(sx(0), sx(v), top, bar)} fill={color(i)} />
                  {ys.length === 1 && <text className="val" x={v >= 0 ? sx(v) + 6 : sx(0) + 6} y={top + bar / 2} dominantBaseline="central">{short(v)}</text>}
                </g>
              )
            })}
          </g>
        ))}
      </Plot>
    )
  }

  const height = 280
  const bottom = height - 26
  const top = 16
  const t = ticks(d.view === 'bar' || (lo >= 0 && lo < hi * 0.4) ? Math.min(0, lo) : lo, d.view === 'bar' ? Math.max(0, hi) : hi, 5)
  const left = Math.max(...t.map((v) => short(v).length)) * 7 + 12
  const right = 16
  const sy = (v: number) => bottom - ((v - t[0]) / (t[t.length - 1] - t[0])) * (bottom - top)
  const grid = t.map((v) => <g key={v}><line className={v === 0 ? 'axis' : 'grid'} x1={left} x2={width - right} y1={sy(v)} y2={sy(v)} /><text className="tick" x={left - 8} y={sy(v)} textAnchor="end" dominantBaseline="central">{short(v)}</text></g>)

  if (d.view === 'bar') {
    const band = (width - left - right) / rows.length
    const bar = Math.max(3, Math.min(24, (band - 10) / ys.length - 2))
    const x0 = (k: number) => left + band * k + (band - ys.length * (bar + 2) + 2) / 2
    if (hover != null) tip = { x: Math.max(0, Math.min(width - 190, left + band * (hover + 0.5) - 90)), y: 0, title: label(rows[hover][xi]), rows: tipRows(rows[hover]) }
    const crowded = band < short(hi).length * 7
    return (
      <Plot tip={tip} height={height} width={width} onLeave={() => setHover(null)} title={d.title}>
        {grid}
        {rows.map((r, k) => (
          <g key={k} className={hover != null && hover !== k ? 'dim' : ''} onPointerEnter={() => setHover(k)}>
            <rect x={left + band * k} y={0} width={band} height={height} fill="transparent" />
            {ys.map((y, i) => {
              const v = num(r[y.i])
              return v == null ? null : <path key={i} d={vbar(x0(k) + i * (bar + 2), bar, sy(0), sy(v))} fill={color(i)} />
            })}
            {ys.length === 1 && !crowded && num(r[ys[0].i]) != null && (
              <text className="val" x={left + band * (k + 0.5)} y={sy(Math.max(0, num(r[ys[0].i])!)) - 6} textAnchor="middle">{short(num(r[ys[0].i])!)}</text>
            )}
            <text className="tick" x={left + band * (k + 0.5)} y={height - 8} textAnchor="middle">{label(r[xi])}</text>
          </g>
        ))}
      </Plot>
    )
  }

  // линия и точки: числовая или временная ось, иначе — по порядку
  const asTime = rows.every((r) => isDate(r[xi]))
  const asNum = rows.every((r) => typeof r[xi] === 'number')
  const pos = (r: Cell[], k: number) => (asTime ? time(r[xi] as string) : asNum ? (r[xi] as number) : k)
  const ps = rows.map(pos)
  const min = Math.min(...ps)
  const max = Math.max(...ps)
  const xt = d.view === 'scatter' ? ticks(min, max, Math.max(3, Math.floor(width / 130))) : []
  const [a, b] = xt.length ? [xt[0], xt[xt.length - 1]] : [min, max]
  const pad = d.view === 'scatter' ? 8 : 14
  const sx = (v: number) => (a === b ? (left + width - right) / 2 : left + pad + ((v - a) / (b - a)) * (width - left - right - pad * 2))
  const px = ps.map(sx)
  // подписи оси X — сколько помещается без наложений
  const every = Math.max(1, Math.ceil(rows.length / Math.max(2, Math.floor((width - left) / (Math.min(widest, 14) * 7 + 18)))))
  const move = (e: React.PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    const mx = e.clientX - box.left
    const my = e.clientY - box.top
    let best = 0
    let dist = Infinity
    px.forEach((x, k) => {
      const dy = d.view === 'scatter' ? Math.min(...ys.map((y) => (num(rows[k][y.i]) == null ? 1e6 : Math.abs(sy(num(rows[k][y.i])!) - my)))) : 0
      const s = Math.hypot(x - mx, dy)
      if (s < dist) {
        dist = s
        best = k
      }
    })
    setHover(d.view === 'scatter' && dist > 40 ? null : best)
  }
  if (hover != null && rows[hover]) {
    tip = { x: px[hover] > width / 2 ? Math.max(0, px[hover] - 196) : px[hover] + 12, y: 10, title: d.view === 'scatter' ? `${d.x}: ${full(rows[hover][xi])}` : isDate(rows[hover][xi]) && String(rows[hover][xi]).length > 7 ? String(rows[hover][xi]) : label(rows[hover][xi]), rows: tipRows(rows[hover]) }
  }
  return (
    <Plot tip={tip} height={height} width={width} onLeave={() => setHover(null)} onMove={move} title={d.title}>
      {grid}
      {d.view === 'scatter'
        ? xt.map((v) => <text key={v} className="tick" x={sx(v)} y={height - 8} textAnchor="middle">{short(v)}</text>)
        : rows.map((r, k) => k % every === 0 && <text key={k} className="tick" x={px[k]} y={height - 8} textAnchor="middle">{label(r[xi]).length > 14 ? label(r[xi]).slice(0, 13) + '…' : label(r[xi])}</text>)}
      {hover != null && d.view === 'line' && <line className="cross" x1={px[hover]} x2={px[hover]} y1={top} y2={bottom} />}
      {ys.map((y, i) => {
        if (d.view === 'scatter') return rows.map((r, k) => num(r[y.i]) != null && <circle key={`${i}-${k}`} className="dot" cx={px[k]} cy={sy(num(r[y.i])!)} r={hover === k ? 6 : 4} fill={color(i)} />)
        let path = ''
        let pen = false // пропуск в данных — разрыв линии, а не ноль
        rows.forEach((r, k) => {
          const v = num(r[y.i])
          if (v != null) path += `${pen ? 'L' : 'M'}${px[k].toFixed(1)},${sy(v).toFixed(1)}`
          pen = v != null
        })
        return (
          <g key={i}>
            <path d={path} fill="none" stroke={color(i)} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            {rows.map((r, k) => {
              const v = num(r[y.i])
              const alone = v != null && num(rows[k - 1]?.[y.i]) == null && num(rows[k + 1]?.[y.i]) == null
              return v != null && (hover === k || alone || k === rows.length - 1) && <circle key={k} className="dot" cx={px[k]} cy={sy(v)} r={4} fill={color(i)} />
            })}
          </g>
        )
      })}
    </Plot>
  )
}

/** Столбец со скруглением только у конца, основание прямое. */
function vbar(x: number, w: number, y0: number, y1: number): string {
  const r = Math.min(4, w / 2, Math.abs(y1 - y0))
  const s = y1 < y0 ? 1 : -1
  return `M${x},${y0}V${y1 + r * s}Q${x},${y1} ${x + r},${y1}H${x + w - r}Q${x + w},${y1} ${x + w},${y1 + r * s}V${y0}Z`
}
function hbar(x0: number, x1: number, y: number, h: number): string {
  const r = Math.min(4, h / 2, Math.abs(x1 - x0))
  const s = x1 > x0 ? -1 : 1
  return `M${x0},${y}H${x1 + r * s}Q${x1},${y} ${x1},${y + r}V${y + h - r}Q${x1},${y + h} ${x1 + r * s},${y + h}H${x0}Z`
}

function Plot({ tip, height, width, onLeave, onMove, title, children }: {
  tip: Tip | null; height: number; width: number; onLeave(): void; onMove?(e: React.PointerEvent<SVGSVGElement>): void; title: string; children: React.ReactNode
}) {
  return (
    <div className="plot" style={{ height }}>
      <svg width={width} height={height} role="img" aria-label={title} onPointerLeave={onLeave} onPointerMove={onMove}>{children}</svg>
      {tip && (
        <div className="plot-tip" style={{ left: tip.x, top: tip.y }}>
          <div className="plot-tip-title">{tip.title}</div>
          {tip.rows.map((r) => <div key={r.i} className="plot-tip-row"><i style={{ background: color(r.i) }} /><b>{r.value}</b><span>{r.name}</span></div>)}
        </div>
      )}
    </div>
  )
}

function Grid({ d }: { d: DataView }) {
  const [sort, setSort] = useState<{ i: number; up: boolean } | null>(null)
  const [limit, setLimit] = useState(50)
  const numeric = useMemo(() => d.columns.map((_, i) => d.rows.some((r) => typeof r[i] === 'number')), [d])
  const rows = useMemo(() => {
    if (!sort) return d.rows
    const { i, up } = sort
    return [...d.rows].sort((a, b) => {
      if (a[i] == null || b[i] == null) return a[i] == null ? (b[i] == null ? 0 : 1) : -1
      const c = typeof a[i] === 'number' && typeof b[i] === 'number' ? (a[i] as number) - (b[i] as number) : String(a[i]).localeCompare(String(b[i]), 'ru', { numeric: true })
      return up ? c : -c
    })
  }, [d, sort])
  return (
    <div className="data-grid selectable">
      <table>
        <thead><tr>{d.columns.map((c, i) => (
          <th key={i} className={numeric[i] ? 'num' : ''} aria-sort={sort?.i === i ? (sort.up ? 'ascending' : 'descending') : 'none'}>
            <button onClick={() => setSort(sort?.i === i ? { i, up: !sort.up } : { i, up: !numeric[i] })}>{c}{sort?.i === i ? (sort.up ? ' ↑' : ' ↓') : ''}</button>
          </th>
        ))}</tr></thead>
        <tbody>{rows.slice(0, limit).map((r, k) => <tr key={k}>{r.map((c, i) => <td key={i} className={typeof c === 'number' ? 'num' : ''}>{full(c)}</td>)}</tr>)}</tbody>
      </table>
      {rows.length > limit && <button className="meta-btn" onClick={() => setLimit(limit + 200)}>Показать ещё ({nf.format(rows.length - limit)})</button>}
    </div>
  )
}

export function DataCard({ d }: { d: DataView }) {
  const [table, setTable] = useState(d.view === 'table')
  const [width, setWidth] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const o = new ResizeObserver(([e]) => setWidth(Math.floor(e.contentRect.width)))
    if (box.current) o.observe(box.current)
    return () => o.disconnect()
  }, [])
  const save = async () => {
    try {
      const path = await api.files.saveTable(d.title, d.columns, d.rows)
      if (path) toast(`Сохранено: ${baseName(path)}`, 'ok')
    } catch (e) {
      toast(`Не удалось сохранить: ${(e as Error).message}`, 'error')
    }
  }
  return (
    <div className="data-card">
      <div className="data-head">
        <div className="data-title">{d.title}{d.unit && !table ? <span>, {d.unit}</span> : null}</div>
        {d.view !== 'table' && (
          <button className="meta-btn" onClick={() => setTable(!table)}>{table ? <><BarChart3 size={13} />График</> : <><Table2 size={13} />Таблица</>}</button>
        )}
        <button className="meta-btn" title="Сохранить в Excel или CSV" onClick={save}><Download size={13} />В Excel</button>
      </div>
      {!table && d.y!.length > 1 && <div className="data-legend">{d.y!.map((n, i) => <span key={n}><i style={{ background: color(i) }} />{n}</span>)}</div>}
      <div ref={box}>{table ? <Grid d={d} /> : width > 0 && <Chart d={d} width={width} />}</div>
      {d.total > d.rows.length && <div className="data-note">Показаны и сохраняются первые {nf.format(d.rows.length)} строк из {nf.format(d.total)}. Полный результат попросите сохранить в файл.</div>}
    </div>
  )
}
