// 在会话日志里找「切换会话」的实验痕迹（只读）。第二版：直接在原始 JSON 文本上找上下文。
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const ROOTS = [
  'C:\\Users\\33802\\.dsh\\sessions',
  'E:\\deepseek\\.backup',
  'E:\\deepseek\\backups',
  'E:\\deepseek\\archive',
]

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const RE = /切换会话|会话切换|切会话|换会话|switchSession|sessionSwitch|会话列表/g

function walk(dir, out, depth = 0) {
  if (depth > 8) return
  let ents
  try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of ents) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out, depth + 1)
    else if (e.name === 'session.v4.jsonl.zstd') out.push(p)
  }
}

function frames(buf) {
  const first = buf.indexOf(MAGIC, 0)
  if (first < 0) return ''
  let pos = first
  const parts = []
  while (pos < buf.length) {
    const next = buf.indexOf(MAGIC, pos + 1)
    const end = next < 0 ? buf.length : next
    try { parts.push(zstdDecompressSync(buf.subarray(pos, end)).toString('utf8')) } catch {}
    pos = end
  }
  return parts.join('\n')
}

const clean = (s) =>
  s.replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\s+/g, ' ').trim()

const files = []
for (const r of ROOTS) if (existsSync(r)) walk(r, files)

const rows = []
for (const f of files) {
  let text
  try { text = frames(readFileSync(f)) } catch { continue }
  if (!RE.test(text)) { RE.lastIndex = 0; continue }
  RE.lastIndex = 0
  const ctxs = []
  let m
  while ((m = RE.exec(text)) && ctxs.length < 6) {
    ctxs.push(clean(text.slice(Math.max(0, m.index - 150), m.index + 190)))
  }
  const mentionsPlugin = /dsh-context-switch/.test(text)
  const st = statSync(f)
  rows.push({ f, mtime: st.mtime, n: (text.match(RE) || []).length, mentionsPlugin, ctxs })
}

rows.sort((a, b) => Number(b.mentionsPlugin) - Number(a.mentionsPlugin) || b.n - a.n)
console.log('会话文件总数:', files.length, '| 命中:', rows.length)
for (const r of rows.slice(0, 8)) {
  console.log(`\n=== ${r.f}\n    ${r.mtime.toISOString()}  命中${r.n}  提到插件:${r.mentionsPlugin}`)
  for (const c of r.ctxs.slice(0, 3)) console.log('    · ' + c.slice(0, 330))
}
