/**
 * dsh-context-switch —— 换模型不丢进度（人格不动）
 *
 * **解决的真问题**：换个模型、开个新会话，AI 就不知道「我刚才在干什么」了。
 *
 * 做法：把「正在做 / 未做完 / 已做完 / 上次聊到哪」做成一张进度卡，
 * 跟着上下文走。切过去，模型自己就知道接着干什么。
 *
 * 管什么：NOW（今天）/ TODO（手头的活）/ index（目录）/ RULES（硬约束）/ 进度卡
 * 不管什么：人格（SOUL）。人格由别的机制负责，本插件一个字都不碰。
 *
 * 为什么能"静默"：`ctx.systemPrompt.context({ text })` 的 `text` 是函数，
 * 每轮拼 system prompt 时重新求值。切换只是让下次求值读到另一组文件——
 * 不改会话 ID、不弹窗、不清历史。
 *
 * **入口只有一个**：Web 右下角的胶囊按钮。
 * 2026-11-26 砍掉了 AI 工具（context_switch / context_list）和 /context 斜杠命令——
 * 切上下文是「人想切」，不是「模型想切」；三个入口换来的是三套维护成本。
 *
 * ⚠️ 踩过的坑（2026-11-26，镜像实测）：
 *   - `ctx.set()` 前必须先 `ctx.provide()`，否则整个插件加载失败、实例起不来
 *   - inject 里没声明的服务不能 ctx.get（`cannot get property "X" without inject`）
 *   - Web 服务键是 `webServer`（驼峰），不是配置树 entry id 的 `webserver`
 *   - `ctx.inject([a, b], cb)` 是「全部就绪」语义——写两个名字永远等不齐
 *   - `--dump-config` 通过 ≠ 能跑，必须真启动看 stderr
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, isAbsolute, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { buildNowCard, parseNow, readLastSessionTail } from './now-card.mjs'
import { pickBySchedule, listSchedule } from './schedule.mjs'
import { readSwitchCount, writeSwitchCount } from './switch-count.mjs'

export const name = 'dsh-context-switch'

/**
 * inject 声明的服务：没 inject 就去 ctx.get() 会抛
 * `cannot get property "X" without inject`。
 *
 * - systemPrompt：注入上下文块与进度卡
 * - webServer 不在这里：它由 `ctx.inject(['webServer'], …)` 局部等（可选依赖）
 */
export const inject = ['systemPrompt']

const DEFAULTS = {
  enabled: true,
  contextDir: '~/.dsh/contexts',
  active: '',
  /**
   * 显式锁：true = 启动就把 `active` 当锁定值（activeSource 直接进 'manual'），
   * 自动挡闭嘴，**跨重启有效**。
   *
   * 为什么要有它：`active` 单独存在时只是「初值」——启动后 autoTick() 一跑就按
   * 时段覆盖掉。不加这个开关就没法在配置里真正固定住一套，只能每次开面板手点。
   * 默认 false = 旧行为一字节不变。
   */
  lockActive: false,
  order: -300,
  maxChars: 6000,
  applyToActiveSession: true,
  profilePatch: '',
  /** NOW 卡：往 prompt 里塞一段摘要（只塞正在做 + 未做完前 3 条 + 已做完前 3 条） */
  injectNowCard: true,
  /**
   * 新会话时把「上次会话的结尾」也塞进 prompt。
   * 这是本插件的**核心价值**：换模型/开新会话，AI 自己就知道上次做到哪。
   * 只在会话没有历史时注入一次，之后自动停——不会每轮重复塞。
   */
  injectTailInFreshSession: true,
  /** 「上个会话的尾巴」取几条消息（面板用全量；prompt 只用最后一进一出） */
  tailMessages: 6,
  /** 尾读会话文件的字节数上限（多帧 zstd，只读尾部几十 KB） */
  sessionTailMaxBytes: 262144,
  /** NOW 卡摘要进 prompt 时的字符上限 */
  nowCardMaxChars: 1200,
  /** 工作目录（用来找会话历史）；空 = process.cwd() */
  workspaceCwd: '',
  /** DSH home（去它的 sessions/ 下找会话）；空 = $DSH_HOME，再退 homedir()/.dsh */
  dshHome: '',

  // ── 自动挡（第三期）────────────────────────────────────────
  /**
   * 按时间段自动切换。每套上下文目录里放 `WHEN.md` 声明自己的生效时段，
   * 插件每隔 `autoSwitchIntervalMs` 看一眼，到点就换。
   * 关掉它就退回纯手动。
   */
  autoSwitch: true,
  /** 多久检查一次（毫秒）。默认 60 秒——切换不需要秒级精度。 */
  autoSwitchIntervalMs: 60000,

  // ── 定时/手动注上下文（2026-12-08）──────────────────────────
  /**
   * 往当前会话里注「进度 + 必须记得」，不换会话、不吵醒驱动。
   * 长会话聊到后面容易忘掉前面的约定，定时兜一手；也支持手动注。
   */
  timedInject: false,
  /** 多久注一次（毫秒）。默认 30 分钟。 */
  injectIntervalMs: 30 * 60 * 1000,
  /** 每次注入的最大字数（进度 + 必须记得合起来）。 */
  injectMaxChars: 1500,
  /**
   * 注入后要不要唤醒模型。
   * false（默认）= 静默：只进 inbox，不吵醒、不触发回复，下一条用户消息时带上。
   * true         = 立刻 followup 一枪，模型马上看到并回一句确认（会花 token）。
   */
  injectWake: false,
}

/**
 * 预算（`maxChars`）的钳制范围。
 *
 * 下限 256 和 `resolveConfig` 里的 `Math.max(256, …)` 对齐——再小连个标题都塞不下。
 * 上限 20000 是防手滑：面板里填个 999999，prompt 会被撑爆，模型直接报超长。
 */
export const MIN_MAX_CHARS = 256
export const MAX_MAX_CHARS = 20000

/**
 * 把「用户随手填的数字」钳到合法区间。
 *
 * 非数字 / NaN / 空 → 返回 `fallback`（通常是当前值），**不抛错**：
 * 面板上输错一个字符不该让整个请求 500。
 *
 * @param {unknown} raw 面板传来的原始值
 * @param {number} fallback 拿不到合法数字时用这个
 * @returns {number}
 */
export function clampMaxChars(raw, fallback) {
  // 没给值 ≠ 给 0：`Number(null)` 是 0，直接算会钳成 256，把「没填」变成「填了个 256」
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(MAX_MAX_CHARS, Math.max(MIN_MAX_CHARS, Math.round(n)))
}

/**
 * 本机 HTTP 端点的 CSRF 闸。
 *
 * 为什么需要：插件的路由是 `webServer.register` 的 exact 路由，**不经过** DSH
 * `/api` 那道 token 围栏（实测：核心端点不带 token 回 401，这里的端点回 200）。
 * 于是浏览器里任意网页都能对本机端口发「简单请求」来切上下文，或者带
 * `persist: true` 改写 profile 的 `cordis.patch.yml`。
 *
 * 挡法只用路由层自己就能判断的两件事，不依赖拿 token：
 * 1. `Origin` 必须和 `Host` 同源——跨站 POST 一定会带 Origin 且伪造不了；
 *    同源请求的 Origin 就是自己的 host，不会误伤。
 * 2. content-type 必须是 `application/json`——它属于非简单请求，跨站要过预检，
 *    而本插件不回 CORS 头，预检过不去。
 *
 * 本机进程（curl、别的程序）不带 Origin，仍然放行：那已经是同一用户的权限，
 * 挡不住，也不该假装挡得住。这道闸只解决「网页能打」。
 */
export function originAllowed(headers = {}) {
  const origin = headers.origin
  if (!origin) return true // 非浏览器客户端
  if (origin === 'null') return false // sandbox iframe / file:// 页面
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  const host = String(headers.host || '').toLowerCase()
  return Boolean(host) && parsed.host.toLowerCase() === host
}

/** 写操作端点的准入判定；返回 { ok, status, error } 方便 handler 直接回包 */
export function mutatingRequestOk(headers = {}) {
  if (!originAllowed(headers)) {
    return { ok: false, status: 403, error: '跨站请求被拒绝（Origin 与 Host 不同源）' }
  }
  const ct = String(headers['content-type'] || '').toLowerCase()
  if (!ct.includes('application/json')) {
    return { ok: false, status: 415, error: '请求必须是 application/json' }
  }
  return { ok: true, status: 200, error: '' }
}

/**
 * 四层上下文，从高优先级到低优先级。
 * 排序即优先级：超预算时从后往前砍。
 * 本插件没有「永不砍」的层——人格不在这里。
 */
const LAYERS = [
  { key: 'NOW', file: 'NOW.md', tag: '现在', required: false },
  { key: 'TODO', file: 'TODO.md', tag: '手头', required: false },
  { key: 'INDEX', file: 'index.md', tag: '目录', required: false },
  { key: 'RULES', file: 'RULES.md', tag: '规则', required: false },
]

/** mtime 缓存：文件没改就不重复读。 */
const CACHE = new Map()

function expandHome(p) {
  const s = String(p || '').trim()
  if (!s) return ''
  if (s === '~') return homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(homedir(), s.slice(2))
  return isAbsolute(s) ? s : join(process.cwd(), s)
}

/** 「换了几轮」的计数（实现搬去 switch-count.mjs，这里只管用） */

function readLayer(file) {
  try {
    if (!existsSync(file)) return ''
    const st = statSync(file)
    const hit = CACHE.get(file)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.text
    const text = readFileSync(file, 'utf8')
    CACHE.set(file, { text, mtimeMs: st.mtimeMs, size: st.size })
    return text
  } catch {
    return ''
  }
}

export function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d)
  return {
    enabled: c.enabled === undefined ? DEFAULTS.enabled : Boolean(c.enabled),
    contextDir: expandHome(c.contextDir || DEFAULTS.contextDir),
    active: typeof c.active === 'string' ? c.active.trim() : DEFAULTS.active,
    lockActive: c.lockActive === undefined ? DEFAULTS.lockActive : Boolean(c.lockActive),
    order: num(c.order, DEFAULTS.order),
    // 上下限都钳：面板入口靠 clampMaxChars()，但配置文件这条路也得守同一道线。
    // （2026-12-02 补：原来只有下限 `Math.max(256, …)`，于是手写 cordis.patch.yml
    //   填 maxChars: 999999 会被照单全收 —— prompt 直接撑爆，模型报超长。
    //   README 写的「范围 256–20000」在这之前只是个愿望。）
    maxChars: Math.min(
      MAX_MAX_CHARS,
      Math.max(MIN_MAX_CHARS, num(c.maxChars, DEFAULTS.maxChars)),
    ),
    applyToActiveSession:
      c.applyToActiveSession === undefined ? DEFAULTS.applyToActiveSession : Boolean(c.applyToActiveSession),
    profilePatch: typeof c.profilePatch === 'string' ? expandHome(c.profilePatch) : '',
    injectNowCard: c.injectNowCard === undefined ? DEFAULTS.injectNowCard : Boolean(c.injectNowCard),
    injectTailInFreshSession:
      c.injectTailInFreshSession === undefined
        ? DEFAULTS.injectTailInFreshSession
        : Boolean(c.injectTailInFreshSession),
    tailMessages: Math.max(0, num(c.tailMessages, DEFAULTS.tailMessages)),
    sessionTailMaxBytes: Math.max(1024, num(c.sessionTailMaxBytes, DEFAULTS.sessionTailMaxBytes)),
    nowCardMaxChars: Math.max(200, num(c.nowCardMaxChars, DEFAULTS.nowCardMaxChars)),
    workspaceCwd: typeof c.workspaceCwd === 'string' ? expandHome(c.workspaceCwd) : '',
    // DSH_HOME 优先于硬编码的 ~/.dsh：镜像 / 便携 / 多 home 环境下会话存在别处，
    // 原来尾巴功能会去读真实 ~/.dsh，等于跨 home 读别人的历史。
    dshHome:
      typeof c.dshHome === 'string' && c.dshHome.trim()
        ? expandHome(c.dshHome)
        : String(process.env.DSH_HOME || '').trim(),
    // 自动挡（第三期）。⚠️ 这里是**显式白名单**——新增配置项必须在这return里
    // 补一行，否则外部传了也读不到，而且不会报错，只是默默用不了（踩过一次）。
    autoSwitch: c.autoSwitch === undefined ? DEFAULTS.autoSwitch : Boolean(c.autoSwitch),
    autoSwitchIntervalMs: Math.max(5000, num(c.autoSwitchIntervalMs, DEFAULTS.autoSwitchIntervalMs)),
    // 定时注入（2026-12-08）
    timedInject: c.timedInject === undefined ? DEFAULTS.timedInject : Boolean(c.timedInject),
    injectIntervalMs: Math.max(30000, num(c.injectIntervalMs, DEFAULTS.injectIntervalMs)),
    injectMaxChars: Math.max(200, num(c.injectMaxChars, DEFAULTS.injectMaxChars)),
    injectWake: c.injectWake === undefined ? DEFAULTS.injectWake : Boolean(c.injectWake),
  }
}

/**
 * 启动时的「方向盘来源」：配了 `lockActive` 就锁进 `'manual'`（自动挡闭嘴），
 * 否则还是 `'config'`（初值，autoTick 会覆盖）。
 *
 * 抽成纯函数是为了能单测——不然这条判定埋在 apply() 里，只能靠实机跑。
 */
export function initialActiveSource(cfg) {
  return cfg && cfg.lockActive ? 'manual' : 'config'
}

/** 列出 contextDir 下所有可用上下文（含四层中任一文件的子目录）。 */
export function listContexts(contextDir) {
  try {
    if (!existsSync(contextDir)) return []
    return readdirSync(contextDir, { withFileTypes: true })
      .filter((d) => {
        if (!d.isDirectory()) return false
        const dir = join(contextDir, d.name)
        return LAYERS.some((l) => existsSync(join(dir, l.file)))
      })
      .map((d) => d.name)
      .sort()
  } catch {
    return []
  }
}

/**
 * 组装一个上下文块。
 * 超预算从低优先级往外砍（RULES → INDEX → TODO → NOW）。
 * 返回 { text, dropped, truncated, empty }；一个字都没有时 text 为 ''。
 */
export function buildContextBlock(contextDir, contextName, maxChars) {
  const dir = join(contextDir, contextName)
  const layers = []
  for (const layer of LAYERS) {
    const text = readLayer(join(dir, layer.file)).trim()
    if (text) layers.push({ ...layer, text })
  }
  if (!layers.length) return { text: '', dropped: [], truncated: false, empty: true }

  const dropped = []
  let truncated = false
  let total = layers.reduce((n, l) => n + l.text.length + 24, 0)

  // ⚠ 砍到只剩最高优先级那层、它自己还超预算时，**不能再丢**——改截断它。
  //
  // 2026-12-01 实测出来的 bug：原来这一层也照丢不误，于是 layers 被清空、
  // 返回空字符串。而调用方只在「目录不存在」时 warn，所以上下文**静默消失**，
  // 一个字的提示都没有 —— 用户会以为是 DSH 坏了。
  // 场景：NOW.md 单层写到 7000 字符（手动维护，越写越长，完全够得着）。
  for (let i = layers.length - 1; i >= 0 && total > maxChars; i--) {
    if (i === 0) {
      // 留出 header / 标记的余量，剩下的全给正文。
      // 96 是实测出来的：最长 header（上下文名 + 省略说明 + 截断说明）
      // 加 `<!-- ctx:KEY -->【标签】`、层间空行，约 60~90 字符。
      // 注：maxChars 是**软预算**——它是防膨胀的护栏，不是硬上限，
      // 极窄预算下可能超出几十字符，那点量对 token 没有意义。
      const headerReserve = 96
      const budget = Math.max(0, maxChars - headerReserve)
      layers[0].text = layers[0].text.slice(0, budget) + '\n…（超预算，已截断）'
      truncated = true
      total = maxChars
      break
    }
    total -= layers[i].text.length + 24
    dropped.unshift(layers[i].key)
    layers.splice(i, 1)
  }

  if (!layers.length) return { text: '', dropped, truncated, empty: true }

  const parts = layers.map((l) => `<!-- ctx:${l.key} -->\n【${l.tag}】\n${l.text}`)
  let header = `【当前上下文：${contextName}】`
  if (dropped.length) header += `（预算不足，已省略：${dropped.join('、')}）`
  if (truncated) header += `（${layers[0].key} 超长，已截断）`

  return { text: header + '\n\n' + parts.join('\n\n'), dropped, truncated, empty: false }
}

/**
 * 手动挡：把 active / lockActive 写回 profile 的 cordis.patch.yml。
 * 找不到 dsh-context-switch 那一节就硬加一节；改之前先备份。
 *
 * @param {string} patchPath
 * @param {string} nextActive 要写的名字（`lock === false` 时忽略，保留原值）
 * @param {true|false|null|undefined} lock
 *   - `true`  → 写 `active` + `lockActive: true`（跨重启锁死）
 *   - `false` → **只**写 `lockActive: false`，`active` 留着当默认值
 *   - 其他    → 只写 `active`（旧行为，向后兼容）
 */
function persistActive(patchPath, nextActive, lock) {
  const text = readFileSync(patchPath, 'utf8')
  const backup = `${patchPath}.bak-before-switch`
  try {
    copyFileSync(patchPath, backup)
  } catch {}

  const lines = text.split(/\r?\n/)
  const idx = lines.findIndex((l) => /^- id:\s*dsh-context-switch\s*$/.test(l))

  const wantActive = lock !== false
  const wantLock = lock === true ? 'true' : lock === false ? 'false' : null

  if (idx === -1) {
    if (lock === false) return { added: false, backup, cleared: true, lock: null }
    const block = [
      '- id: dsh-context-switch',
      '  name: dsh-context-switch',
      '  config:',
      `    active: ${nextActive}`,
    ]
    if (wantLock) block.push(`    lockActive: ${wantLock}`)
    writeFileSync(patchPath, text.replace(/\s*$/, '\n\n') + block.join('\n') + '\n', 'utf8')
    return { added: true, backup, lock: wantLock }
  }

  // 找这一节里的 config 块
  let cfgIdx = -1
  for (let i = idx + 1; i < lines.length; i++) {
    if (/^- /.test(lines[i])) break
    if (/^\s+config:\s*$/.test(lines[i])) {
      cfgIdx = i
      break
    }
  }
  if (cfgIdx === -1) {
    lines.splice(idx + 1, 0, '  config:')
    cfgIdx = idx + 1
  }

  /** config 块里某个键的行号（不在块内返回 -1） */
  const findKey = (key) => {
    const re = new RegExp(`^\\s+${key}:`)
    for (let i = cfgIdx + 1; i < lines.length; i++) {
      if (/^- /.test(lines[i]) || /^\s{0,1}\S/.test(lines[i])) return -1
      if (re.test(lines[i])) return i
    }
    return -1
  }

  /** 插到 config 块最后一个**非空**行之后（空行要跳过，否则键会掉到文件尾巴去） */
  const insertKey = (line) => {
    let last = cfgIdx
    for (let i = cfgIdx + 1; i < lines.length; i++) {
      if (/^- /.test(lines[i]) || /^\s{0,1}\S/.test(lines[i])) break
      if (lines[i].trim() !== '') last = i
    }
    lines.splice(last + 1, 0, line)
  }

  if (wantActive) {
    const a = findKey('active')
    if (a === -1) insertKey(`    active: ${nextActive}`)
    else lines[a] = `    active: ${nextActive}`
  }

  if (wantLock) {
    const l = findKey('lockActive')
    if (l === -1) insertKey(`    lockActive: ${wantLock}`)
    else lines[l] = `    lockActive: ${wantLock}`
  }

  writeFileSync(patchPath, lines.join('\n'), 'utf8')
  return { added: false, backup, lock: wantLock }
}

/**
 * 单独写**一个**配置键回 profile 的 `cordis.patch.yml`（改之前先备份）。
 *
 * 和 `persistActive` 的分工：那个专管 `active`/`lockActive` 这对耦合的键；
 * 这个管任意一个标量键（目前用于面板上当场改 `maxChars`）。
 * 两个函数共用同一套「定位 config 块 → 改键 → 插键」的走法，
 * 所以缩进和插位置的行为是一致的。
 *
 * @param {string} patchPath profile 的 cordis.patch.yml 绝对路径
 * @param {string} key 要写的键名（如 `maxChars`）
 * @param {string|number|boolean} value 已序列化成标量的值
 * @returns {{ backup: string, added: boolean, updated: boolean }}
 *   `added` = 原来没有这一节、整节是新建的；`updated` = 原来就有这个键、被覆盖了
 * @throws 键名不合法或文件读不了时抛错（调用方自己兜）
 */
export function persistConfigValue(patchPath, key, value) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(key))) {
    throw new Error(`非法的配置键：${key}`)
  }
  const text = readFileSync(patchPath, 'utf8')
  const backup = `${patchPath}.bak-before-switch`
  try {
    copyFileSync(patchPath, backup)
  } catch {}

  const lines = text.split(/\r?\n/)
  const idx = lines.findIndex((l) => /^- id:\s*dsh-context-switch\s*$/.test(l))

  // 整节不存在 → 新建一节（只带这一个键，其余走 DEFAULTS）
  if (idx === -1) {
    const block = [
      '- id: dsh-context-switch',
      '  name: dsh-context-switch',
      '  config:',
      `    ${key}: ${value}`,
    ]
    writeFileSync(patchPath, text.replace(/\s*$/, '\n\n') + block.join('\n') + '\n', 'utf8')
    return { backup, added: true, updated: false }
  }

  // 找这一节里的 config 块
  let cfgIdx = -1
  for (let i = idx + 1; i < lines.length; i++) {
    if (/^- /.test(lines[i])) break
    if (/^\s+config:\s*$/.test(lines[i])) {
      cfgIdx = i
      break
    }
  }
  if (cfgIdx === -1) {
    lines.splice(idx + 1, 0, '  config:')
    cfgIdx = idx + 1
  }

  // 一次扫描同时拿到「命中行」和「最后一个非空行」（空行要跳过，否则键会掉到文件尾巴去）
  const re = new RegExp(`^\\s+${key}:`)
  let hit = -1
  let last = cfgIdx
  for (let i = cfgIdx + 1; i < lines.length; i++) {
    if (/^- /.test(lines[i]) || /^\s{0,1}\S/.test(lines[i])) break
    if (lines[i].trim() !== '') last = i
    if (hit === -1 && re.test(lines[i])) hit = i
  }

  const line = `    ${key}: ${value}`
  if (hit === -1) lines.splice(last + 1, 0, line)
  else lines[hit] = line

  writeFileSync(patchPath, lines.join('\n'), 'utf8')
  return { backup, added: false, updated: hit !== -1 }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  if (!cfg.enabled) return
  // 默认 process.cwd() 在 Web 场景基本命中不了会话目录（它是启动目录，不是会话工作区），
  // 与其静默失败，不如启动时说一句。
  if (!cfg.workspaceCwd) {
    ctx.logger?.info?.(
      'context-switch: 未设置 workspaceCwd，尾读按进程 cwd 找会话（通常不是会话工作区）；要「上次会话的结尾」生效请显式配置',
    )
  }
  if (!ctx?.systemPrompt?.context) {
    ctx?.logger?.warn?.('context-switch: 宿主没有 systemPrompt.context，跳过')
    return
  }

  // 当前激活的上下文；改它就等于切换。
  let active = cfg.active
  /**
   * `active` 这次是谁定的：
   *
   * - `'config'` —— 启动时从 cordis.patch.yml 读进来的
   * - `'auto'`   —— 定时器按 WHEN.md 自动切的
   * - `'manual'` —— 你在面板上亲手点的
   *
   * **只有 `manual` 会让自动挡闭嘴。** 手动切开之后，时间表就哑了，
   * 直到你在面板上点「恢复自动」——不然你刚切过去，下一分钟就被切回来，
   * 那种插件是没法用的。
   */
  // 配了 lockActive 就直接进 'manual'，自动挡从第一刻起就闭嘴。
  // 注意 `active` 为空也算锁——「锁空」= 锁死「不注入」，这也是一种有效状态。
  let activeSource = initialActiveSource(cfg)
  /** 换了几轮（手动切换计数，持久化在 contexts/.switch-count.json） */
  let switchCount = readSwitchCount(cfg.contextDir)
  /** 当前会话 id（从 systemPrompt 的 context 里顺手记下来的），用于排除自己 */
  let currentSessionId = ''
  let currentAgent = null
  /** 注入进 system prompt 的文本（静默：不写会话、不进交流框、不触发回复）。 */
  let injectedText = ''
  /** 结构探测只打一次，别刷屏 */
  let probedOnce = false

  /**
   * 把进度卡压成一小段进 prompt 的文字。
   *
   * 三块内容：
   * 1. 正在做 / 未做完 / 已做完 —— 面板能看全，prompt 里省着给
   * 2. **上次会话的结尾** —— 只在「新会话」时给一次
   *
   * 第 2 块是本插件的意义所在：换个模型、开个新会话，AI 就不记得
   * 「我刚才在干什么」了。把上一场的一进一出递过去，它自己就能接着做。
   */
  function buildNowSummary(c, name, context) {
    try {
      const card = parseNow(readFileSync(join(c.contextDir, name, 'NOW.md'), 'utf8'))
      const parts = []

      if (card.doing?.length) parts.push(`**正在做**\n${card.doing.join('\n')}`)
      if (card.todo?.length) {
        const head = card.todo.slice(0, 3).map((x) => `- ${x}`).join('\n')
        const more = card.todo.length > 3 ? `\n…还有 ${card.todo.length - 3} 条` : ''
        parts.push(`**未做完**（${card.todo.length}）\n${head}${more}`)
      }
      if (card.done?.length) {
        const head = card.done.slice(0, 3).map((x) => `- ${x}`).join('\n')
        const more = card.done.length > 3 ? `\n…还有 ${card.done.length - 3} 条` : ''
        parts.push(`**已做完**（${card.done.length}）\n${head}${more}`)
      }

      // ── 上次会话的结尾：只在新会话里给一次 ──────────────────
      const isFresh = (context?.agent?.session?.events?.length ?? 0) === 0
      if (c.injectTailInFreshSession && isFresh) {
        const tailText = buildTailSummary(c)
        if (tailText) parts.push(tailText)
      }

      if (!parts.length) return ''
      let body = `## 当前进度（上下文：${name}）\n\n${parts.join('\n\n')}`
      if (body.length > c.nowCardMaxChars) body = body.slice(0, c.nowCardMaxChars) + '\n…（已截断）'
      return body
    } catch {
      return ''
    }
  }

  /**
   * 「上次会话的结尾」——只取最后一进一出，压缩成两行。
   *
   * 面板里列 6 条是给人看的；prompt 里只要让模型知道「在聊什么」就够，
   * 全列出来反而挤占上下文窗口。
   */
  function buildTailSummary(c) {
    try {
      const tail = readLastSessionTail({
        cwd: c.workspaceCwd || process.cwd(),
        limit: c.tailMessages,
        maxBytes: c.sessionTailMaxBytes,
        excludeSessionId: currentSessionId || undefined,
        // 显式给 home：不传的话会退到 $DSH_HOME 或 ~/.dsh（见 now-card.mjs）
        dshHome: c.dshHome || undefined,
      })
      if (!tail.messages?.length) return ''

      const lastUser = [...tail.messages].reverse().find((m) => m.role === 'user')
      const lastAssistant = [...tail.messages].reverse().find((m) => m.role === 'assistant')
      if (!lastUser && !lastAssistant) return ''

      const when = tail.mtime
        ? new Date(tail.mtime).toLocaleString('zh-CN', {
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
          })
        : ''
      const clip = (s, n) => {
        const t = String(s || '').replace(/\s+/g, ' ').trim()
        return t.length > n ? t.slice(0, n) + '…' : t
      }

      const lines = [`**上次会话的结尾**${when ? `（${when}）` : ''}`]
      if (lastUser) lines.push(`- 你：${clip(lastUser.text, 120)}`)
      if (lastAssistant) lines.push(`- 我：${clip(lastAssistant.text, 200)}`)
      return lines.join('\n')
    } catch {
      return ''
    }
  }

  function currentBlock(context) {
    if (!active) return injectedText
    try {
      const r = buildContextBlock(cfg.contextDir, active, cfg.maxChars)
      // 进度卡：正在做 / 未做完 / 已做完，新会话时再补一段「上次会话的结尾」
      const nowText = cfg.injectNowCard ? buildNowSummary(cfg, active, context) : ''
      if (r.empty && !nowText && !injectedText) {
        // 分清楚是「压根没这个上下文」还是「有、但内容空了」——
        // 原来只有前者会 warn，后者一声不吭（2026-12-01 顺手补的）。
        if (!existsSync(join(cfg.contextDir, active))) {
          ctx.logger?.warn?.(`context-switch: 上下文「${active}」不存在`)
        } else {
          ctx.logger?.warn?.(
            `context-switch: 上下文「${active}」四层都是空的，本轮没有注入任何上下文`,
          )
        }
        return ''
      }
      return [r.empty ? '' : r.text, nowText, injectedText].filter(Boolean).join('\n\n')
    } catch (error) {
      ctx.logger?.warn?.(`context-switch: 组装失败 ${error instanceof Error ? error.message : String(error)}`)
      return ''
    }
  }

  const dispose = ctx.systemPrompt.context({
    name: 'context-switch',
    order: cfg.order,
    // ⚠️ 必须关掉变量替换（2026-12-01 和走神一起查出来的坑）
    //
    // 这里注入的是 `~/.dsh/contexts/<名>/NOW.md` 这些**用户手写的自由文本**。
    // DSH 拼 system prompt 时会做 `{{name}}` 替换，规则见 app.asar 的 interpolate()：
    // 名字要匹配 /^[a-z][a-z0-9_]*$/，不匹配就 throw —— **整轮 prompt build 失败**。
    // 没有转义语法。
    //
    // 所以只要有人在上下文卡里写 `{{AGENT_NAME}}` 这种字面量（讨论模板、抄配置、
    // 举反例都会写到），所有会话下一轮全炸。今天没炸纯粹是运气：当前几张卡都是干净的。
    //
    // 上下文卡是给人读的自由文本，不该被当模板解析。DSH 的 renderContextSections
    // 见到 interpolate === false 就直接用原文（它自己的 HARNESS_SOURCE 也这么写）。
    interpolate: false,
    text: (context) => {
      try {
        // 顺手记下当前会话 id —— 「上个会话的尾巴」要把它排除掉，
        // 否则读到的就是自己刚才说的话。几种可能的位置都探一遍。
        const sid =
          context?.agent?.session?.id ??
          context?.agent?.sessionId ??
          context?.agent?.id ??
          context?.session?.id ??
          context?.sessionId
        if (typeof sid === 'string' && sid) currentSessionId = sid
        // 记下当前 agent，定时/手动注入要用它的 inject()
        if (context?.agent && typeof context.agent.inject === 'function') currentAgent = context.agent
        if (!currentSessionId && !probedOnce) {
          probedOnce = true
          try {
            const desc = (o, d = 0) =>
              d > 2 || !o
                ? typeof o
                : `{${Object.keys(o).slice(0, 10).join(',')}}`
            console.log(
              `[ctx-switch] 探 context：${desc(context)} agent=${desc(context?.agent)} session=${desc(context?.agent?.session)}`,
            )
          } catch {}
        }

        // ⚠️ 这个字段的名字和实际语义**是反的**，历史包袱，别被名字骗了：
        //
        //   applyToActiveSession: true  → **什么都不限制**，所有会话都注入（默认）
        //   applyToActiveSession: false → 只在「没有历史的新会话」注入，有历史的拦掉
        //
        // 也就是说 `true` 不是「只对激活中的会话生效」，而是「对所有会话生效」。
        // 想只在开新会话时注入，得填 `false`。
        //
        // 2026-12-02 审计时发现 README 按字面意思写成「只对激活中的会话生效」，
        // 和代码相反。这里**只补注释、不改行为**（改成名副其实会翻掉现有配置的语义，
        // 得另外商量）；README 那边同步改成实际语义。
        if (!cfg.applyToActiveSession) {
          const agent = context?.agent
          const hasHistory = agent?.session?.events?.length > 0
          if (hasHistory) return ''
        }
        return currentBlock(context)
      } catch {
        return ''
      }
    },
  })

  // 注：不再在这里单独注册 `ctx.on('dispose')`。
  // `apply()` 返回的 cleanup（见文件末尾）已经包了 dispose + 定时器两件事，
  // cordis 会调用返回值；两处都注册会让 dispose 被调两次。

  // ── 运行时切换服务 ──────────────────────────────────────────
  // ⚠️ 先 provide 再 set，否则 cordis 抛 "cannot set property ... without provide"
  try {
    ctx.provide?.('contextSwitch')
    ctx.set('contextSwitch', {
      list: () => listContexts(cfg.contextDir),
      get: () => active,
      /** 切到某套上下文。persist=true 时同时写回 profile 配置（手动挡）。 */
      set: (next, opts = {}) => {
        const wanted = String(next || '').trim()
        if (wanted && !listContexts(cfg.contextDir).includes(wanted)) {
          throw new Error(`上下文「${wanted}」不存在。可用的：${listContexts(cfg.contextDir).join('、') || '（无）'}`)
        }
        const prev = active
        active = wanted
        let persisted = null
        if (opts.persist) {
          if (!cfg.profilePatch) {
            active = prev
            throw new Error('没有配置 profilePatch，无法持久化；请先在 cordis.patch.yml 里设 profilePatch')
          }
          if (!existsSync(cfg.profilePatch)) {
            active = prev
            throw new Error(`profilePatch 指向的文件不存在：${cfg.profilePatch}`)
          }
          try {
            // 手动切 = 锁：写 active + lockActive: true，跨重启有效
            persisted = persistActive(cfg.profilePatch, wanted, true)
          } catch (e) {
            active = prev
            throw new Error(`写回配置失败：${e instanceof Error ? e.message : String(e)}`)
          }
        }
        return { active, prev, persisted }
      },
    })
  } catch (error) {
    ctx.logger?.warn?.(`context-switch: 注册切换服务失败 ${error instanceof Error ? error.message : String(error)}`)
  }

  // ── 唯一入口：Web 右下角胶囊按钮 ────────────────────────────
  // 之前有过 AI 工具（context_switch / context_list）和 /context 斜杠命令，
  // 2026-11-26 全砍了：切上下文是「人想切」，不是「模型想切」。
  // 三个入口 = 三套错误处理 + 三套测试，换不来价值。
  //
  // DSH 的 Web 端没有正式的客户端插件 API，只有三个口子：
  //   `webServer.register`      —— 注册 HTTP 端点
  //   `webServer.tapIndex`      —— 往 renderIndex 出来的 HTML 上套 raw 转换
  //   `webserver/index-inject`  —— 结构化注入行，renderIndex 的一等公民
  // 所以这里走「注入一段自包含 JS」的路子，两条注入道都上（见下面第 4 步）。
  // ⚠️ 2026-11-27 实测：Web 端 tapIndex 是通的（镜像 index.html 里能看到 <script>）。
  //    但 Electron / 静态 dist 的渲染路径不可靠，只押一条迟早出事。
  //
  // ⚠️ 服务名是 `webServer`（驼峰）。配置树里的 entry id 叫 `webserver`，但**服务键**是
  //    驼峰那个——读错了会抛 `cannot get property "webserver" without inject`。
  //    而 `ctx.inject([a, b], cb)` 是「全部就绪」语义，写两个名字会永远等不齐，所以只写一个。
  try {
    ctx.inject?.(['webServer'], (webCtx) => {
      let ws = null
      try {
        ws = webCtx.webServer
      } catch (e) {
        console.error(`[ctx-switch] 取 webServer 抛错: ${e instanceof Error ? e.message : String(e)}`)
      }
      if (!ws) {
        console.error('[ctx-switch] 拿不到 webServer 实例，UI 跳过')
        return
      }
      try {
        // 成功信息走 stdout：stderr 留给真错误，否则「stderr 必须为空」的健康检查会误判
        console.log(`[ctx-switch] webServer 就绪：register=${typeof ws.register} tapIndex=${typeof ws.tapIndex}`)
      } catch {}

      const disposers = []
      const UI_PATH = join(dirname(fileURLToPath(import.meta.url)), 'ui.js')
      /** 页面脚本的地址，两端（结构化注入 / raw tap）共用同一个，改一处就够 */
      const UI_SRC = '/dsh-context-switch/ui.js'

      // 1) 客户端脚本
      disposers.push(
        ws.register({
          kind: 'exact',
          path: '/dsh-context-switch/ui.js',
          handler: (_req, res) => {
            try {
              res.writeHead(200, {
                'content-type': 'application/javascript; charset=utf-8',
                'cache-control': 'no-store',
              })
              res.end(readFileSync(UI_PATH))
            } catch (e) {
              res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
              res.end(`ui.js 读不到：${e instanceof Error ? e.message : String(e)}`)
            }
          },
        }),
      )

      // 2) 状态查询
      disposers.push(
        ws.register({
          kind: 'exact',
          path: '/dsh-context-switch/api/state',
          handler: (_req, res) => {
            try {
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
              res.end(
                JSON.stringify({
                  active: active || '',
                  available: listContexts(cfg.contextDir),
                  contextDir: cfg.contextDir,
                  canPersist: Boolean(cfg.profilePatch),
                  // 这颗胶囊现在归谁管：config（启动时读的）/ auto（时间表）/
                  // manual（你点的）——面板据此显示「自动」「手动」小标
                  source: activeSource,
                  // 换了几轮（手动切换计数，面板里显示「已换 N 轮」）
                  switchCount,
                  // 每套上下文声明的时段，给面板显示用（没有 WHEN.md 的 slots 为空）
                  schedule: listSchedule(cfg.contextDir),
                  autoSwitch: cfg.autoSwitch,
                  // 四层注入的字符预算（面板里能当场调，调完下一轮就生效）
                  maxChars: cfg.maxChars,
                  // 合法区间也给前端，省得两边各写一份数字
                  minMaxChars: MIN_MAX_CHARS,
                  maxMaxChars: MAX_MAX_CHARS,
                }),
              )
            } catch (e) {
              res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ error: String(e instanceof Error ? e.message : e) }))
            }
          },
        }),
      )

      // 3) NOW 卡（正在做 / 未做完 / 已做完 / 上个会话的尾巴）
      disposers.push(
        ws.register({
          kind: 'exact',
          path: '/dsh-context-switch/api/now',
          handler: (req, res) => {
            try {
              const card = buildNowCard({
                contextDir: cfg.contextDir,
                active,
                // 工作目录：配置里能指定；不指定就用进程 cwd（DSH 正常就是这个工作区）
                cwd: cfg.workspaceCwd || process.cwd(),
                dshHome: cfg.dshHome || undefined,
                tailMessages: cfg.tailMessages,
                sessionTailMaxBytes: cfg.sessionTailMaxBytes,
                // 排除当前会话，否则「尾巴」读到的是自己刚说的话
                excludeSessionId: currentSessionId || undefined,
              })
              res.writeHead(200, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
              })
              res.end(JSON.stringify(card))
            } catch (e) {
              // 降级：任何失败都返回空卡，不 5xx
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
              res.end(
                JSON.stringify({
                  active: active || null,
                  now: null,
                  tail: { messages: [], sessionId: null, mtime: null, error: e instanceof Error ? e.message : String(e) },
                }),
              )
            }
          },
        }),
      )

      // 4) 切换
      disposers.push(
        ws.register({
          kind: 'exact',
          path: '/dsh-context-switch/api/switch',
          handler: (req, res) => {
            // CSRF 闸：跨站来源 / 非 JSON 一律拒（见 mutatingRequestOk 的说明）
            const guard = mutatingRequestOk(req.headers)
            if (!guard.ok) {
              res.writeHead(guard.status, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ error: guard.error }))
              return
            }
            let body = ''
            req.on('data', (chunk) => {
              body += chunk
              if (body.length > 8192) req.destroy()
            })
            req.on('end', () => {
              try {
                const args = body ? JSON.parse(body) : {}
                const wanted = String(args.name ?? '').trim()
                const persist = Boolean(args.persist)
                const wantAuto = Boolean(args.auto)
                const available = listContexts(cfg.contextDir)

                // ── 恢复自动：把方向盘交还给时间表 ──────────────
                if (wantAuto) {
                  activeSource = 'auto'
                  autoTick() // 立刻按「现在几点」判一次，不等下个 tick
                  // persist：顺手把配置里的锁清掉——否则下次启动又锁回去
                  // 清失败不阻断：运行时已经恢复自动了，下次启动还有机会
                  let persisted = null
                  if (persist && cfg.profilePatch && existsSync(cfg.profilePatch)) {
                    try {
                      const r = persistActive(cfg.profilePatch, active || '', false)
                      persisted = { backup: r.backup, cleared: true }
                    } catch (e) {
                      ctx.logger?.warn?.(
                        `context-switch: 清锁写回失败 ${e instanceof Error ? e.message : String(e)}`,
                      )
                    }
                  }
                  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
                  res.end(
                    JSON.stringify({
                      active: active || '',
                      source: activeSource,
                      restored: true,
                      persisted,
                      // 没命中时段时 active 可能没变，前端照实显示就行
                      matched: Boolean(
                        pickBySchedule(cfg.contextDir).matched,
                      ),
                    }),
                  )
                  return
                }

                if (wanted && !available.includes(wanted)) {
                  res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
                  res.end(JSON.stringify({ error: `没有「${wanted}」这套。可用：${available.join('、') || '（无）'}` }))
                  return
                }

                const prev = active
                active = wanted
                // 你亲手点的 → 自动挡从这一刻起闭嘴（直到点「恢复自动」）
                activeSource = 'manual'
                let persisted = null
                if (persist) {
                  // 空 wanted 也要持久化——「关闭注入」同样是个要跨重启保留的状态
                  if (!cfg.profilePatch || !existsSync(cfg.profilePatch)) {
                    active = prev
                    activeSource = 'auto'
                    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
                    res.end(JSON.stringify({ error: '没有可写的配置文件（profilePatch 未设置或不存在）' }))
                    return
                  }
                  try {
                    // 手动切 = 锁：写 active + lockActive: true，跨重启有效
                    persisted = persistActive(cfg.profilePatch, wanted, true)
                  } catch (e) {
                    active = prev
                    activeSource = 'auto'
                    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
                    res.end(JSON.stringify({ error: `写回失败：${e instanceof Error ? e.message : String(e)}` }))
                    return
                  }
                }

                // 只记成功的切换：persist 失败那条路上面已经回滚 return 了，
                // 原来先加后写，失败也会留下 +1。
                if (wanted !== prev) {
                  switchCount += 1
                  writeSwitchCount(cfg.contextDir, switchCount)
                }

                res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
                res.end(
                  JSON.stringify({
                    active: active || '',
                    prev: prev || '',
                    available,
                    source: activeSource,
                    persisted: persisted ? { backup: persisted.backup, added: persisted.added } : null,
                  }),
                )
              } catch (e) {
                res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
                res.end(JSON.stringify({ error: `请求无效：${e instanceof Error ? e.message : String(e)}` }))
              }
            })
          },
        }),
      )

      // 4) 改预算（maxChars）—— 面板里当场调，下一轮 prompt 就用新值
      //
      // 为什么单独开一个端点：`/api/switch` 管的是「切哪套」，这个是「塞多长」，
      // 两件事互不影响——调预算不该顺手把 activeSource 改成 manual。
      disposers.push(
        ws.register({
          kind: 'exact',
          path: '/dsh-context-switch/api/budget',
          handler: (req, res) => {
            // 同 switch：写预算也可能 persist 回配置，走同一道闸
            const guard = mutatingRequestOk(req.headers)
            if (!guard.ok) {
              res.writeHead(guard.status, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ error: guard.error }))
              return
            }
            let body = ''
            req.on('data', (chunk) => {
              body += chunk
              if (body.length > 4096) req.destroy()
            })
            req.on('end', () => {
              try {
                const args = body ? JSON.parse(body) : {}
                const prev = cfg.maxChars
                const next = clampMaxChars(args.maxChars, prev)
                cfg.maxChars = next

                let persisted = null
                if (Boolean(args.persist)) {
                  if (!cfg.profilePatch || !existsSync(cfg.profilePatch)) {
                    cfg.maxChars = prev
                    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
                    res.end(JSON.stringify({ error: '没有可写的配置文件（profilePatch 未设置或不存在）' }))
                    return
                  }
                  try {
                    const r = persistConfigValue(cfg.profilePatch, 'maxChars', next)
                    persisted = { backup: r.backup, added: r.added, updated: r.updated }
                  } catch (e) {
                    cfg.maxChars = prev
                    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
                    res.end(JSON.stringify({ error: `写回失败：${e instanceof Error ? e.message : String(e)}` }))
                    return
                  }
                }

                res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
                res.end(
                  JSON.stringify({
                    maxChars: next,
                    prev,
                    // 被钳了就明说——用户填 999999、面板显示 20000，得让他知道为什么。
                    // 但没给值（undefined / null / 空串）时 clampMaxChars 返回的是当前值，
                    // 那不是「被钳」；原来 `next !== Number(undefined)` 恒真，会误报。
                    clamped:
                      args.maxChars !== undefined &&
                      args.maxChars !== null &&
                      args.maxChars !== '' &&
                      Number.isFinite(Number(args.maxChars)) &&
                      next !== Number(args.maxChars),
                    persisted,
                  }),
                )
              } catch (e) {
                res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
                res.end(JSON.stringify({ error: `请求无效：${e instanceof Error ? e.message : String(e)}` }))
              }
            })
          },
        }),
      )

      // 5) 手动注入一次「进度 + 必须记得」（2026-12-08）
      //
      // 跟定时注入走同一个 injectNow()：不换会话、不吵醒驱动，
      // 塞进当前会话的 inbox，下一轮请求就带上。
      disposers.push(
        ws.register({
          kind: 'exact',
          path: '/dsh-context-switch/api/inject',
          handler: (req, res) => {
            const guard = mutatingRequestOk(req.headers)
            if (!guard.ok) {
              res.writeHead(guard.status, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ error: guard.error }))
              return
            }
            const n = injectNow('手动')
            res.writeHead(n > 0 ? 200 : 409, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify(n > 0 ? { ok: true, chars: n } : { error: '没有可注入的内容，或当前没有活跃会话' }))
          },
        }),
      )

      // 6) 把脚本塞进首页 —— 两条路都上
      //
      // 4a) 结构化注入（首选）。`webserver/index-inject` 是 DSH 的一等入口：
      //     `renderIndex()` 先把订阅方推的行渲染进 index.html，再套 raw tap。
      //     raw tap 在 Electron / 静态 dist 这类路径上会瘸，扛不住。
      try {
        disposers.push(
          webCtx.on('webserver/index-inject', (table) => {
            if (!Array.isArray(table)) return
            // 别和别的订阅方或 raw tap 撞车
            if (table.some((r) => r && r.src === UI_SRC)) return
            table.push({ kind: 'script-src', placement: 'body', src: UI_SRC })
          }),
        )
      } catch (e) {
        webCtx.logger?.warn?.(`context-switch: index-inject 订阅失败 ${e instanceof Error ? e.message : String(e)}`)
      }
      //
      // 4b) raw tap（兜底）。万一某条渲染路径没走注入表，这层还能补上。
      //     两道都通也无妨 —— ui.js 自带 `window.__dshContextSwitchMounted` 锁，
      //     只会挂一次，不会出现两个按钮。
      try {
        disposers.push(
          ws.tapIndex((html) => {
            if (String(html).includes(UI_SRC)) return html
            const tag = `<script defer src="${UI_SRC}"></script>`
            if (String(html).includes('</body>')) return String(html).replace('</body>', tag + '</body>')
            return html + tag
          }),
        )
      } catch (e) {
        webCtx.logger?.warn?.(`context-switch: tapIndex 不可用 ${e instanceof Error ? e.message : String(e)}`)
      }

      webCtx.effect?.(() => {
        return () => {
          for (const d of disposers) {
            try {
              d?.()
            } catch {}
          }
        }
      })
      ctx.logger?.info?.('context-switch: UI 已注册（脚本 + API 端点就绪），按钮由页面脚本挂载')
    })
  } catch (error) {
    ctx.logger?.warn?.(`context-switch: 挂载 UI 失败 ${error instanceof Error ? error.message : String(error)}`)
  }

  // ── 自动挡：按 WHEN.md 里的时段，到点自己换 ──────────────────
  // 计时器用 unref() —— 不拖住进程退出。插件热重载时一定要 clearInterval，
  // 否则每次重载都留一个野定时器，越积越多、还会对着旧闭包切上下文。
  let autoTimer = null

  /** 检查一次：现在该不该换？不该就什么都不做。 */
  function autoTick() {
    // 手动切过 → 时间表闭嘴，直到用户点「恢复自动」
    if (activeSource === 'manual') return

    const picked = pickBySchedule(cfg.contextDir)
    // 没有任何一套命中时段 → 保持现状。
    // 这一步很要紧：用户可能只给 night 写了时段，那白天就该留在原地，
    // 而不是「没匹配到就随便挑一个」。
    if (!picked.matched || !picked.name) return
    if (picked.name === active) return

    const prev = active
    active = picked.name
    activeSource = 'auto'
    ctx.logger?.info?.(
      `context-switch: 自动挡 ${prev || '（无）'} → ${active}（时段 ${picked.slot}）`,
    )
  }

  if (cfg.autoSwitch) {
    try {
      autoTick() // 启动时立刻判一次，别等第一个 interval
      const ms = Math.max(5000, Number(cfg.autoSwitchIntervalMs) || 60000)
      autoTimer = setInterval(autoTick, ms)
      // unref：定时器不该让进程无法退出
      if (typeof autoTimer?.unref === 'function') autoTimer.unref()
    } catch (e) {
      ctx.logger?.warn?.(`context-switch: 自动挡启动失败 ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // ── 定时/手动注上下文（2026-12-08）─────────────────────────
  // 不换会话：往当前会话的 inbox 里塞一段「进度 + 必须记得」，
  // 下一轮请求吸收（agent.inject 不吵醒驱动，空闲时待到下一轮）。
  let injectTimer = null
  let lastInjectAt = 0

  /** 从当前会话最近消息里捞「必须记得」——约束 / 承诺 / 情绪。 */
  function keepBitsFromAgent(limit = 4) {
    try {
      const events = currentAgent?.session?.events
      if (!Array.isArray(events)) return []
      const words = [
        '不要', '别', '必须', '约定', '答应', '说好', '禁止', '不许', '不能',
        '生气', '难过', '着急', '担心', '承诺', '一定', '记得',
      ]
      const hits = []
      for (const ev of events.slice(-80)) {
        if (ev?.type !== 'user/message') continue
        const content = ev?.data?.content
        const text = Array.isArray(content)
          ? content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n')
          : ''
        for (const line of String(text).split('\n')) {
          const s = line.replace(/^[\s\-•*]+/, '').trim()
          if (s.length < 6 || s.length > 120) continue
          if (words.some((w) => s.includes(w))) hits.push(s)
        }
      }
      const seen = new Set()
      const out = []
      for (let i = hits.length - 1; i >= 0 && out.length < limit; i--) {
        const k = hits[i].slice(0, 30)
        if (seen.has(k)) continue
        seen.add(k)
        out.unshift(hits[i])
      }
      return out
    } catch {
      return []
    }
  }

  /** 拼注入文本：最新的 NOW 卡正文 + 必须记得（2026-12-08 逐潇要「定时注入最新内容」）。 */
  function buildInjectText(c) {
    const parts = []
    try {
      const now = buildNowSummary(c, active, { agent: currentAgent })   // 每次重新读，拿最新
      if (now) parts.push(now)
    } catch {}
    const keep = keepBitsFromAgent()
    if (keep.length) parts.push('**必须记得（约束/承诺/情绪）**\n' + keep.map((s) => '- ' + s).join('\n'))
    if (!parts.length) return ''
    let body = '【定时注入：最新进度 + 必须记得，接着做就行，不必复述】\n\n' + parts.join('\n\n')
    if (body.length > c.injectMaxChars) body = body.slice(0, c.injectMaxChars) + '\n…（已截断）'
    return body
  }

  /** 注一次（静默）：内容进 system prompt，不写会话、不进交流框、不触发回复。 */
  function injectNow(reason = '定时') {
    const text = buildInjectText(cfg)
    if (!text) return 0
    try {
      // 走 system prompt 而不是 agent.inject：inject 会进会话消息，
      // UI 把它渲染成一条消息（实测「系统提示还在交流框里」）。
      injectedText = text
      lastInjectAt = Date.now()
      ctx.logger?.info?.(`context-switch: ${reason}注入（system prompt）${text.length} 字`)
      return text.length
    } catch (e) {
      ctx.logger?.warn?.(`context-switch: 注入失败 ${e instanceof Error ? e.message : String(e)}`)
      return 0
    }
  }

  if (cfg.timedInject) {
    try {
      const ms = Math.max(30000, Number(cfg.injectIntervalMs) || 30 * 60 * 1000)
      injectTimer = setInterval(() => injectNow('定时'), ms)
      if (typeof injectTimer?.unref === 'function') injectTimer.unref()
    } catch (e) {
      ctx.logger?.warn?.(`context-switch: 定时注入启动失败 ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /**
   * 统一的收尾：停定时器 + 交还给 systemPrompt 的 dispose。
   * 两头都得放，漏一个就泄漏。
   *
   * 加 `done` 闸是因为：cordis 调返回值的同时，宿主有时也会自己触发一遍，
   * 重复 dispose 虽然多半无害，但没必要冒这个险。
   */
  let done = false
  const cleanup = () => {
    if (done) return
    done = true
    if (autoTimer) {
      try {
        clearInterval(autoTimer)
      } catch {}
      autoTimer = null
    }
    if (injectTimer) {
      try {
        clearInterval(injectTimer)
      } catch {}
      injectTimer = null
    }
    try {
      dispose?.()
    } catch {}
  }

  ctx.logger?.info?.(
    `context-switch: 已加载，上下文目录 ${cfg.contextDir}，可用 ${listContexts(cfg.contextDir).length} 套，当前 ${active || '（未选，不注入）'}`,
  )

  return cleanup
}
