/**
 * now-card.mjs —— NOW 卡的解析与会话尾巴读取。
 *
 * 两件事：
 * 1. **parseNow**：把一套上下文里的 `NOW.md` 解析成结构化数据
 *    （正在做 / 未做完 / 已做完 / 黑板 / 其他）。**容错优先**——
 *    格式写歪了、只有标题、整篇纯文本，都得能读出来，绝不能让面板空掉。
 * 2. **readLastSessionTail**：从 DSH 的会话存储里捞出「本工作区上一次会话的最后几条」。
 *
 * 会话文件是 `session.v4.jsonl.zstd`，**多帧 zstd** 追加写（一个大文件几千帧）。
 * 所以要**尾读**：只读最后几十 KB，从后往前找帧头（magic `28 B5 2F FD`），
 * 逐帧解压、拼起来、取最后几条。全量解 12 MB 是浪费，而且会卡死主进程。
 *
 * @module dsh-context-switch/now-card
 */
import { readFileSync, readdirSync, statSync, existsSync, openSync, readSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { zstdDecompressSync } from 'node:zlib'

/** zstd 帧头 magic：`28 B5 2F FD` */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 二级标题 → 分区名的别名表（后面比较时会去空格、转小写） */
const SECTION_ALIASES = {
  doing: ['正在做', '进行中', 'doing', 'now'],
  todo: ['未做完', '待办', '还没做', 'todo'],
  done: ['已做完', '已完成', 'done'],
  board: ['黑板', 'board', '备注'],
}

const norm = (s) => String(s ?? '').trim().replace(/[:：\s]/g, '').toLowerCase()

function matchSection(title) {
  const t = norm(title)
  for (const [key, aliases] of Object.entries(SECTION_ALIASES)) {
    if (aliases.some((a) => t === norm(a) || t.startsWith(norm(a)))) return key
  }
  return null
}

/**
 * 把 NOW.md 的原始文本解析成结构化对象。
 *
 * @param {string} raw
 * @returns {{ title: string, doing: string[], todo: string[], done: string[],
 *             board: string, others: Array<{ heading: string, body: string }>,
 *             parsed: boolean }}
 */
export function parseNow(raw) {
  const text = String(raw ?? '')
  const out = { title: '', doing: [], todo: [], done: [], board: '', others: [], parsed: false }
  if (!text.trim()) return out

  // 按 `## ` 切块；第一个块是 `# 标题` 和 `## 之前` 的内容
  const lines = text.split(/\r?\n/)
  const blocks = []
  let cur = { heading: null, body: [] }

  for (const line of lines) {
    const m = /^(#{1,3})\s+(.*)$/.exec(line)
    if (m && m[1].length === 2) {
      blocks.push(cur)
      cur = { heading: m[2], body: [] }
    } else if (m && m[1].length === 1) {
      // `# 标题` —— 单独的就不当分区，只取标题名
      if (!out.title) out.title = m[2].trim()
      cur.body.push(line)
    } else {
      cur.body.push(line)
    }
  }
  blocks.push(cur)

  const isListLine = (l) => /^\s*[-*+]\s+/.test(l) || /^\s*[-*+]\s+\[[ xX]\]\s+/.test(l)
  const stripMark = (l) => l.replace(/^\s*[-*+]\s+\[[ xX]\]\s+/, '').replace(/^\s*[-*+]\s+/, '').trim()
  const isChecked = (l) => /^\s*[-*+]\s+\[[xX]\]\s+/.test(l)

  for (const b of blocks) {
    const body = b.body.join('\n').trim()
    if (b.heading === null) {
      // 第一个块：可能是标题行 + 没归类的正文
      const rest = b.body.filter((l) => !/^#\s/.test(l)).join('\n').trim()
      if (rest) out.others.push({ heading: '（开头）', body: rest })
      continue
    }

    const key = matchSection(b.heading)
    if (key === 'board') {
      out.board = body
      out.parsed = true
      continue
    }
    if (key === 'doing') {
      // 「正在做」通常是一句话，不是列表；列表也接
      const listLines = b.body.filter(isListLine)
      if (listLines.length) {
        out.doing.push(...listLines.map(stripMark))
      } else if (body) {
        out.doing.push(body)
      }
      out.parsed = true
      continue
    }
    if (key === 'todo' || key === 'done') {
      // 优先认 `- [ ]` / `- [x]`；没有的话退化成普通列表
      const checked = b.body.filter((l) => isListLine(l) && isChecked(l))
      const plain = b.body.filter((l) => isListLine(l) && !isChecked(l))
      if (key === 'done') {
        const items = [...checked, ...plain].map(stripMark).filter(Boolean)
        out.done.push(...items)
        // done 区里混着的未勾选项，也算 done（用户写了就是做完了）
      } else {
        const items = [...plain, ...checked].map(stripMark).filter(Boolean)
        out.todo.push(...items)
        // todo 区里勾过的，挪去 done
        for (const l of checked) out.done.push(stripMark(l))
        out.todo = out.todo.filter((x) => !checked.map(stripMark).includes(x) || !checked.length)
        out.todo = [...b.body.filter((l) => isListLine(l) && !isChecked(l)).map(stripMark)].filter(Boolean)
      }
      out.parsed = true
      continue
    }

    // 不认识的标题：原样留着，不丢内容
    if (body) out.others.push({ heading: b.heading, body })
  }

  // 兜底：完全没认出一个分区 → 整篇当「正在做」，保证面板不空
  if (!out.parsed) {
    const plain = text.replace(/^#\s+.*$/m, '').trim()
    if (plain) out.doing.push(plain)
  }

  return out
}

/**
 * 读一套上下文里的 NOW.md 并解析。找不到就返回 `null`（面板不显示这一块）。
 *
 * @param {string} contextDir
 * @param {string} name  上下文名（子目录名）
 * @returns {null | ReturnType<typeof parseNow> & { file: string }}
 */
export function readNowCard(contextDir, name) {
  if (!contextDir || !name) return null
  const file = join(contextDir, name, 'NOW.md')
  if (!existsSync(file)) return null
  try {
    return { ...parseNow(readFileSync(file, 'utf8')), file }
  } catch {
    return null
  }
}

/** 把工作目录转成 DSH 会话存储的目录名：`E:\work` → `--E-work--` */
export function cwdToSessionDirName(cwd) {
  const s = String(cwd ?? '')
  if (!s) return null
  const replaced = s.replace(/[:\\/]+/g, '-').replace(/^-+|-+$/g, '')
  return `--${replaced}--`
}

/**
 * 从会话文件尾部读出最后几帧并解压。
 *
 * @param {string} file
 * @param {number} maxBytes 最多读文件尾部这么多字节
 * @returns {string[]} 解压后的行
 */
function readTailLines(file, maxBytes = 262144) {
  const size = statSync(file).size
  const start = Math.max(0, size - maxBytes)
  const want = size - start
  if (want <= 0) return []

  // ⚠️ **真尾读**：只把最后 maxBytes 字节读进内存。
  //
  // 原来是 `readFileSync(file)` —— 不带范围 = 整个文件全读，然后才 subarray 截尾。
  // 本模块头注释写「全量解 12 MB 是浪费，而且会卡死主进程」、README 写「只能尾读 + 切帧」，
  // 但代码照读不误：`~/.dsh/sessions` 里有 50 MB 的会话文件，一次 /api/now 就全进内存。
  // 2026-12-02 审计发现，改成 openSync + readSync 只读尾部这一段。
  let buf
  const fd = openSync(file, 'r')
  try {
    buf = Buffer.allocUnsafe(want)
    const got = readSync(fd, buf, 0, want, start)
    if (got < want) buf = buf.subarray(0, got)
  } finally {
    try {
      closeSync(fd)
    } catch {
      /* 关不掉不影响读到的数据 */
    }
  }

  // 从第一个完整帧头开始 —— 起点可能切在某个帧的中间，前面那半个帧解不动
  const firstMagic = buf.indexOf(ZSTD_MAGIC, 0)
  const slice = firstMagic === -1 ? buf : buf.subarray(firstMagic)

  const lines = []
  let pos = 0
  while (pos < slice.length) {
    const next = slice.indexOf(ZSTD_MAGIC, pos + 1)
    const end = next === -1 ? slice.length : next
    try {
      const out = zstdDecompressSync(slice.subarray(pos, end))
      if (out?.length) lines.push(...out.toString('utf8').split('\n').filter(Boolean))
    } catch {
      // 坏帧跳过——文件末尾可能正在写
    }
    pos = end
  }
  return lines
}

/** 把可能是 JSON 富文本块（`[{type:"text",text:"…"}]`）的字段还原成纯文本 */
function flattenText(v) {
  if (v == null) return ''
  if (typeof v === 'string') {
    const s = v.trim()
    // DSH 的 data.text 常常是 JSON 字符串化的富文本块
    if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
      try {
        const parsed = JSON.parse(s)
        const walk = (n) => {
          if (n == null) return ''
          if (typeof n === 'string') return n
          if (Array.isArray(n)) return n.map(walk).join('')
          if (typeof n === 'object') {
            if (typeof n.text === 'string') return n.text
            if (n.content) return walk(n.content)
          }
          return ''
        }
        const out = walk(parsed)
        if (out) return out
      } catch {
        // 不是 JSON，就当普通字符串
      }
    }
    return v
  }
  if (Array.isArray(v)) return v.map(flattenText).join('')
  if (typeof v === 'object') {
    if (typeof v.text === 'string') return v.text
    if (v.content) return flattenText(v.content)
  }
  return ''
}

/** 从一行事件里取出「这是条对话消息」的正文；不是就返回 null */
function pickMessage(line) {
  let ev
  try {
    ev = JSON.parse(line)
  } catch {
    return null
  }
  const t = String(ev?.type ?? '')

  // 工具结果、系统事件一律不要 —— 尾巴只放「人说的话」和「我说的话」
  if (/tool|system|job|patch|approval|hook|mcp|notice/i.test(t)) return null

  const d = ev?.data ?? {}
  const role = d.role ?? d.message?.role ?? null
  const raw =
    d.text ?? d.content ?? d.message?.content ?? (typeof d === 'string' ? d : '') ?? ''
  const text = flattenText(raw)

  if (!text || !text.trim()) return null

  // 角色判定：只留 user / assistant
  let r = role
  if (!r) r = /user/i.test(t) ? 'user' : /assistant/i.test(t) ? 'assistant' : null
  if (r !== 'user' && r !== 'assistant') return null

  const trimmed = text.trim()

  // ── 剥掉 DSH 塞在 user 消息里的运行时噪音 ────────────────
  // 判定在**解开富文本之后**做——否则 `[{…}]` 会被误认成方括号开头的系统消息。
  // ── 剥掉 DSH 塞在 user 消息里的运行时噪音 ────────────────
  // 判定在**解开富文本之后**做——否则 `[{…}]` 会被误认成方括号开头的系统消息。
  //
  // 除了已知的系统短语，还有一条通用规则：**以 markdown 标题（`# `）开头的
  // user 消息也算系统注入**——DSH 的注入件（SOUL / NOW / MEMORY / 运行时快照）
  // 都是这个形状。真人很少一开口就打一级标题。
  const SYSTEM_LEAD =
    /^(#{1,6}\s|<!--|Time sampled|Browser time zone|Current runtime context|Current working directory|Current DSH file policy|Current DeepSeek Harness|Approval prompts are disabled|长期记忆（|长期记忆\(|\[SCHEDULE|\[REMINDER|\[SYSTEM|\[NOTICE)/i

  if (SYSTEM_LEAD.test(trimmed)) {
    // 系统块可能接在用户输入前面：按空行切段，丢掉系统段，留下剩下的
    const paras = trimmed.split(/\n{2,}/)
    const keep = paras.filter((p) => !SYSTEM_LEAD.test(p.trim()))
    const stripped = keep.join('\n\n').trim()
    if (!stripped) return null
    const hasCJK = /[\u4e00-\u9fff]/.test(stripped)
    // 剥完还是一整段英文长文 → 纯系统噪音，丢掉
    if (!hasCJK && stripped.length > 60) return null
    return { role: r, text: stripped.slice(0, 600), time: ev?.time ?? null, seq: ev?.seq ?? null }
  }

  if (trimmed.length < 2) return null
  return { role: r, text: trimmed.slice(0, 600), time: ev?.time ?? null, seq: ev?.seq ?? null }
}

/**
 * 读「本工作区上一次会话的最后几条消息」。
 *
 * 选法：`~/.dsh/sessions/<cwd 转义>/` 下，按 mtime 最新的 `session.v4.jsonl.zstd`，
 * 且**不是当前会话**。全程容错——任何一步失败都返回 `{ messages: [], error }`，不抛。
 *
 * @param {object} o
 * @param {string} [o.cwd]              工作目录（默认 process.cwd()）
 * @param {number} [o.limit=6]          取最后几条消息
 * @param {number} [o.maxBytes=262144]  尾读字节数
 * @param {string} [o.excludeSessionId] 排除的会话 id（当前会话）
 * @param {string} [o.dshHome]          默认 `~/.dsh`
 * @returns {{ messages: Array<{role:string,text:string,time:number|null,seq:number|null}>,
 *             sessionId: string | null, mtime: number | null, error: string | null }}
 */
export function readLastSessionTail(o = {}) {
  const cwd = o.cwd || process.cwd()
  const limit = Number.isFinite(o.limit) && o.limit > 0 ? o.limit : 6
  const maxBytes = Number.isFinite(o.maxBytes) && o.maxBytes > 0 ? o.maxBytes : 262144
  const dshHome = o.dshHome || join(homedir(), '.dsh')
  // 「正在写」的会话 = 当前会话。默认排除 90 秒内动过的文件，
  // 这样不依赖 DSH 给不给会话 id 也能排掉自己。
  const activeWindowMs = Number.isFinite(o.activeWindowMs) ? o.activeWindowMs : 90000
  const empty = { messages: [], sessionId: null, mtime: null, error: null }

  const dirName = cwdToSessionDirName(cwd)
  if (!dirName) return { ...empty, error: '拿不到工作目录' }

  const root = join(dshHome, 'sessions', dirName)
  if (!existsSync(root)) return { ...empty, error: `没有会话目录：${dirName}` }

  const nowMs = Date.now()
  let candidates = []
  try {
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const sid = ent.name
      if (o.excludeSessionId && sid === o.excludeSessionId) continue
      const f = join(root, sid, 'session.v4.jsonl.zstd')
      if (!existsSync(f)) continue
      try {
        const mtime = statSync(f).mtimeMs
        // 跳过「正在写」的那个（大概就是当前会话）
        if (activeWindowMs > 0 && nowMs - mtime < activeWindowMs) continue
        candidates.push({ sid, file: f, mtime })
      } catch {}
    }
  } catch (e) {
    return { ...empty, error: `读会话目录失败：${e instanceof Error ? e.message : String(e)}` }
  }

  if (!candidates.length) return { ...empty, error: '没有更早的会话' }
  candidates.sort((a, b) => b.mtime - a.mtime)
  const pick = candidates[0]

  let lines
  try {
    lines = readTailLines(pick.file, maxBytes)
  } catch (e) {
    return { ...empty, sessionId: pick.sid, mtime: pick.mtime, error: `解压失败：${e instanceof Error ? e.message : String(e)}` }
  }

  const msgs = []
  for (const l of lines) {
    const m = pickMessage(l)
    if (m) msgs.push(m)
  }

  if (!msgs.length) {
    return { messages: [], sessionId: pick.sid, mtime: pick.mtime, error: '会话里没找到对话消息' }
  }

  // 取最后 limit 条；**但如果里面一条 user 都没有，就往前找到最近的一条 user**
  // —— 否则会出现「尾巴全是 AI 自己在干活」，那对判断「上次聊到哪」毫无用处。
  //
  // ⚠️ 找到之后**不能把中间几十条全带上**（实测能拉到 45 条），
  //    只保留「那一条 user + 最近 limit-1 条」，总数仍然受 limit 约束。
  let picked = msgs.slice(-limit)
  if (!picked.some((m) => m.role === 'user')) {
    let userIdx = -1
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'user') {
        userIdx = i
        break
      }
    }
    if (userIdx >= 0) {
      const lastN = msgs.slice(-(Math.max(1, limit - 1)))
      picked = [msgs[userIdx], ...lastN].slice(0, Math.max(limit, 2))
    }
  }

  return { messages: picked, sessionId: pick.sid, mtime: pick.mtime, error: null }
}

/**
 * 汇总成面板要吃的对象。
 *
 * @param {object} o
 * @returns {{ active: string|null, now: ReturnType<typeof parseNow> | null,
 *             tail: ReturnType<typeof readLastSessionTail> }}
 */
export function buildNowCard(o = {}) {
  const now = readNowCard(o.contextDir, o.active)
  const tail = o.includeTail === false
    ? { messages: [], sessionId: null, mtime: null, error: null }
    : readLastSessionTail({
        cwd: o.cwd,
        limit: o.tailMessages,
        maxBytes: o.sessionTailMaxBytes,
        excludeSessionId: o.excludeSessionId,
        dshHome: o.dshHome,
      })
  return { active: o.active || null, now, tail }
}
