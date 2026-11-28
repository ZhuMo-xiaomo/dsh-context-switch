/**
 * schedule.mjs —— 按 WHEN.md 里的时段决定「现在用哪套上下文」。
 *
 * 容错优先：文件缺失 / 格式写歪 → 那套不参与自动挡，绝不抛错。
 *
 * @module dsh-context-switch/schedule
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const SLOT_HEADINGS = ['时段', '时间', '生效时段', 'when', 'time']

const norm = (s) => String(s ?? '').trim().replace(/[:：\s]/g, '').toLowerCase()

/** `"22:00"` → 1320（一天里的第几分钟）；不合法返回 null */
function parseClock(s) {
  const m = /^(\d{1,2})[:：](\d{2})$/.exec(String(s ?? '').trim())
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (!Number.isFinite(h) || !Number.isFinite(min)) return null
  if (h < 0 || h > 24 || min < 0 || min > 59) return null
  if (h === 24 && min !== 0) return null
  return h * 60 + min
}

/** 分钟数 → `"HH:MM"`，只用于显示 */
export function fmtClock(minutes) {
  const m = Math.max(0, Number(minutes) || 0)
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

/** `"22:00-06:00"` → { start, end, text }；横线 / 波浪 / 至 / 到 都认 */
function parseSlot(text) {
  const s = String(text ?? '').trim()
  if (!s) return null
  const m = /^(.+?)\s*(?:-|~|–|—|至|到)\s*(.+)$/.exec(s)
  if (!m) return null
  const start = parseClock(m[1])
  const end = parseClock(m[2])
  if (start == null || end == null) return null
  return { start, end, text: `${fmtClock(start)}-${fmtClock(end)}` }
}

/**
 * 解析 WHEN.md。读 `## 时段` 那一节的正文；没有二级标题就整篇当正文。
 * @returns {{ slots: Array<{start:number,end:number,text:string}>, ok: boolean }}
 */
export function parseWhen(raw) {
  const text = String(raw ?? '')
  if (!text.trim()) return { slots: [], ok: false }

  const wanted = []
  let inSection = false
  let sawHeading = false

  for (const line of text.split(/\r?\n/)) {
    const h2 = /^##\s+(.*)$/.exec(line)
    if (h2) {
      sawHeading = true
      const title = norm(h2[1])
      inSection = SLOT_HEADINGS.some((a) => title === norm(a) || title.startsWith(norm(a)))
      continue
    }
    if (sawHeading) {
      if (inSection) wanted.push(line)
    } else if (!/^#\s/.test(line)) {
      wanted.push(line)
    }
  }

  const slots = []
  for (const p of wanted.join('\n').split(/[,，;；\n]+/).map((x) => x.trim()).filter(Boolean)) {
    const s = parseSlot(p)
    if (s) slots.push(s)
  }
  return { slots, ok: slots.length > 0 }
}

/**
 * 某个分钟数是否落在时段内。
 *
 * ⚠️ 跨午夜：start > end 时命中区间是 [start, 24:00) ∪ [0, end)，
 *    不能写成 `m >= start && m < end`（那样永远 false）。
 */
export function inSlot(minutes, slot) {
  const m = ((Number(minutes) % 1440) + 1440) % 1440
  const { start, end } = slot
  if (start === end) return false
  if (start < end) return m >= start && m < end
  return m >= start || m < end
}

/** 时段长度（分钟），用于「更具体优先」的比较 */
function slotLength(slot) {
  const { start, end } = slot
  if (start === end) return 0
  return start < end ? end - start : 1440 - start + end
}

/**
 * 扫 contextDir，列出每套上下文的时段声明。
 * 没有 WHEN.md 的也登记（hasWhen: false），面板要显示。
 */
export function listSchedule(contextDir) {
  try {
    if (!existsSync(contextDir)) return []
    const out = []
    for (const ent of readdirSync(contextDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const file = join(contextDir, ent.name, 'WHEN.md')
      if (!existsSync(file)) {
        out.push({ name: ent.name, slots: [], hasWhen: false })
        continue
      }
      try {
        const { slots } = parseWhen(readFileSync(file, 'utf8'))
        out.push({ name: ent.name, slots, hasWhen: true })
      } catch {
        out.push({ name: ent.name, slots: [], hasWhen: true })
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return []
  }
}

/**
 * 现在该用哪套。
 *
 * - **一套都没命中 → name: null**，调用方必须保持现状，不要乱切
 * - 多套命中 → 取时段更短的（更具体），一样长按名字
 */
export function pickBySchedule(contextDir, date = new Date()) {
  const all = listSchedule(contextDir)
  const minutes = date.getHours() * 60 + date.getMinutes()

  const hits = []
  for (const entry of all) {
    for (const slot of entry.slots) {
      if (inSlot(minutes, slot)) hits.push({ name: entry.name, slot, len: slotLength(slot) })
    }
  }
  if (!hits.length) return { name: null, slot: null, matched: false, all }

  hits.sort((a, b) => a.len - b.len || a.name.localeCompare(b.name))
  const best = hits[0]
  return { name: best.name, slot: best.slot.text, matched: true, all }
}
