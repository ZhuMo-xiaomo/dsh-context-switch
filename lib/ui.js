/**
 * dsh-context-switch 的浏览器端 UI：右下角一个小胶囊按钮，点开是上下文列表。
 *
 * 为什么走这个路子：DSH 的 Web 端只暴露 `webServer.register`（注册端点）和
 * `webServer.tapIndex`（往 index.html 里塞标签）两个口子，没有正式的客户端插件 API。
 * 所以这里就是一个自包含的原生 JS，不依赖框架，注入即用。
 *
 * 获取数据 / 切换都走 `/dsh-context-switch/api/*`，由插件在服务端实现。
 */
;(() => {
  'use strict'
  if (window.__dshContextSwitchMounted) return
  window.__dshContextSwitchMounted = true

  const BASE = '/dsh-context-switch'

  // 整个挂载过程包一层：以前它一旦抛错就静默死掉，页面上什么都没有，
  // 只能靠翻服务端日志猜「到底挂没挂」。现在失败会在页面角落留一条红字。
  try {

  // ── 样式 ──────────────────────────────────────────────────
  const style = document.createElement('style')
  style.textContent = `
    /* 按钮：默认按「输入框工具栏」的样子长——28×28 的圆，跟旁边那个 + 一样大。
       数值是照 DSH 自己的 + 按钮量出来的（28×28 / radius:999px / rgb(245,246,247)），
       不是为了好看瞎定的；DSH 改版后这里要跟着重新量。 */
    #dcs-btn {
      position: relative;
      display: grid; place-items: center;
      width: 28px; height: 28px; flex: 0 0 auto;
      padding: 0; border: 0; border-radius: 999px;
      background: rgb(245, 246, 247); color: rgb(15, 17, 21);
      cursor: pointer; user-select: none;
      transition: background .12s ease, transform .12s ease;
    }
    #dcs-btn:hover { background: rgb(233, 236, 239); }
    #dcs-btn:active { transform: scale(.94); }
    @media (prefers-color-scheme: dark) {
      #dcs-btn { background: rgba(255,255,255,.10); color: #e5e7eb; }
      #dcs-btn:hover { background: rgba(255,255,255,.17); }
    }
    #dcs-btn > svg { width: 14px; height: 14px; display: block; }

    /* 小圆点：贴在按钮右下角。绿=有上下文在注入，灰=关着。 */
    #dcs-dot {
      position: absolute; right: 1px; bottom: 1px;
      width: 6px; height: 6px; border-radius: 50%;
      background: #22c55e;
      box-shadow: 0 0 0 1.5px rgb(245, 246, 247);
    }
    @media (prefers-color-scheme: dark) {
      #dcs-dot { box-shadow: 0 0 0 1.5px #2b2c30; }
    }
    #dcs-btn[data-off="1"] #dcs-dot { background: #9ca3af; }

    /* 文字标签：塞进输入框时藏起来（28px 放不下），只在降级浮窗里露脸 */
    #dcs-label {
      display: none;
      max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      font: 12px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif;
    }

    /* 降级：找不到输入框那排（DSH 改版了）就退回右下角浮着——旧样子原样保留，
       最坏情况也不会比之前差。 */
    #dcs-btn[data-dcs-place="floating"] {
      position: fixed; right: 18px; bottom: 96px; z-index: 2147483000;
      display: flex; align-items: center; gap: 6px;
      width: auto; height: auto; padding: 7px 12px;
      background: rgba(255,255,255,.92);
      border: 1px solid rgba(0,0,0,.10);
      box-shadow: 0 2px 10px rgba(0,0,0,.10);
      backdrop-filter: blur(6px);
      transition: transform .12s ease, box-shadow .12s ease;
    }
    #dcs-btn[data-dcs-place="floating"]:hover {
      transform: translateY(-1px); box-shadow: 0 4px 14px rgba(0,0,0,.14);
    }
    #dcs-btn[data-dcs-place="floating"]:active { transform: translateY(0); }
    @media (prefers-color-scheme: dark) {
      #dcs-btn[data-dcs-place="floating"] {
        background: rgba(32,33,36,.92); border-color: rgba(255,255,255,.12);
      }
    }
    #dcs-btn[data-dcs-place="floating"] #dcs-dot {
      position: static; width: 7px; height: 7px; box-shadow: none;
    }
    #dcs-btn[data-dcs-place="floating"] #dcs-label { display: inline; }

    /* 提示气泡：按钮只有 28px 塞不下字，切换结果改成旁边冒一句就走 */
    /* 切换记录 + 文件位置：一行「已换 N 轮」，一行「文件在哪」 */
  .dcs-meta {
    padding: 6px 12px;
    font: 11px/1.6 ui-monospace, Menlo, Consolas, monospace;
    color: #6b7280;
    display: flex;
    flex-direction: column;
    gap: 2px;
    border-top: 1px solid rgba(0, 0, 0, 0.06);
  }
  .dcs-meta span {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .dcs-meta code {
    font-size: 10px;
  }
  #dcs-flash {
      position: fixed; z-index: 2147483001;
      display: none; padding: 4px 9px; border-radius: 8px;
      font: 11.5px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
      color: #fff; background: rgba(24, 26, 30, .88);
      box-shadow: 0 4px 14px rgba(0,0,0,.18);
      pointer-events: none; white-space: nowrap;
    }
    #dcs-flash[data-show="1"] { display: block; }

    /* 面板：位置由 JS 算（placePanel）。它挂在 body 上、用 fixed 定位，
       所以不受卡片/滚动容器的 overflow 和 transform 影响——比塞进按钮里稳。 */
    #dcs-panel {
      position: fixed; left: 0; top: 0; z-index: 2147483000;
      width: 220px; max-height: 60vh; overflow: auto;
      box-sizing: border-box;
      border-radius: 12px; padding: 8px;
      font: 12px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
      color: #1f2937; background: rgba(255,255,255,.97);
      border: 1px solid rgba(0,0,0,.10);
      box-shadow: 0 8px 28px rgba(0,0,0,.18);
      backdrop-filter: blur(10px);
      display: none;
    }
    #dcs-panel[data-open="1"] { display: block; }
    @media (prefers-color-scheme: dark) {
      #dcs-panel { color: #e5e7eb; background: rgba(32,33,36,.97); border-color: rgba(255,255,255,.12); }
    }
    .dcs-head {
      font-size: 11px; opacity: .55; padding: 4px 8px 6px;
      display: flex; justify-content: space-between; align-items: center;
    }
    .dcs-item {
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      padding: 7px 8px; border-radius: 8px; cursor: pointer;
    }
    .dcs-item:hover { background: rgba(0,0,0,.06); }
    @media (prefers-color-scheme: dark) { .dcs-item:hover { background: rgba(255,255,255,.08); } }
    .dcs-item[data-active="1"] { background: rgba(34,197,94,.14); font-weight: 600; }
    .dcs-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dcs-tag { font-size: 10px; opacity: .5; flex: 0 0 auto; }
    .dcs-empty { padding: 10px 8px; opacity: .55; }
    .dcs-sep { height: 1px; margin: 6px 4px; background: rgba(127,127,127,.22); }
    .dcs-save {
      padding: 7px 8px; border-radius: 8px; cursor: pointer;
      display: flex; align-items: center; gap: 6px; opacity: .85;
    }
    .dcs-save:hover { background: rgba(0,0,0,.06); }
    @media (prefers-color-scheme: dark) { .dcs-save:hover { background: rgba(255,255,255,.08); } }

    /* ── 预算输入（四层合计塞多少字）────────────────────── */
    .dcs-budget {
      display: flex; align-items: center; gap: 6px;
      padding: 5px 8px; border-radius: 8px; opacity: .9;
    }
    .dcs-budget-label { flex: 0 0 auto; opacity: .8; }
    .dcs-budget-input {
      flex: 1 1 auto; min-width: 0;
      font: inherit; font-size: 11.5px; text-align: right;
      padding: 3px 6px; border-radius: 6px;
      border: 1px solid rgba(127,127,127,.32);
      background: transparent; color: inherit;
      /* 面板窄，把 number 输入框的上下箭头去掉，不然数字被挤没 */
      -moz-appearance: textfield;
    }
    .dcs-budget-input::-webkit-outer-spin-button,
    .dcs-budget-input::-webkit-inner-spin-button {
      -webkit-appearance: none; margin: 0;
    }
    .dcs-budget-input:focus {
      outline: none; border-color: rgba(59,130,246,.55);
      box-shadow: 0 0 0 2px rgba(59,130,246,.12);
    }
    .dcs-budget-unit { flex: 0 0 auto; opacity: .5; font-size: 10.5px; }
    @media (prefers-color-scheme: dark) {
      .dcs-budget-input { border-color: rgba(255,255,255,.22); }
    }

    /* ── 自动挡 ──────────────────────────────────────────── */
    /* 每套上下文右边的小时段，比如「22:00-06:00」 */
    .dcs-when { font-size: 9.5px; opacity: .42; flex: 0 0 auto; letter-spacing: .01em; }
    /* 手动/自动的小标记，跟在标题后面 */
    .dcs-badge {
      font-size: 9px; padding: 0 5px; border-radius: 8px; line-height: 14px;
      background: rgba(59,130,246,.16); color: #2563eb; flex: 0 0 auto;
    }
    @media (prefers-color-scheme: dark) {
      .dcs-badge { background: rgba(96,165,250,.20); color: #93c5fd; }
    }
    .dcs-badge[data-kind="manual"] { background: rgba(245,158,11,.16); color: #d97706; }
    @media (prefers-color-scheme: dark) {
      .dcs-badge[data-kind="manual"] { background: rgba(251,191,36,.20); color: #fbbf24; }
    }

    /* ── 进度卡 ─────────────────────────────────────────── */
    .dcs-now { margin-top: 4px; border-top: 1px solid rgba(127,127,127,.22); padding-top: 6px; }
    .dcs-now-hint {
      font-size: 9.5px; opacity: .4; padding: 1px 6px 5px;
      letter-spacing: .02em;
    }
    .dcs-now-sec { padding: 4px 2px 6px; }
    .dcs-now-h {
      display: flex; align-items: center; justify-content: space-between;
      font-size: 10px; letter-spacing: .04em; opacity: .5; padding: 2px 6px 4px;
    }
    .dcs-now-n {
      font-size: 9px; padding: 0 5px; border-radius: 8px;
      background: rgba(127,127,127,.22); line-height: 14px;
    }
    .dcs-now-b { font-size: 11.5px; line-height: 1.5; padding: 0 6px; }
    .dcs-now-li { display: flex; gap: 5px; align-items: flex-start; }
    .dcs-now-m { opacity: .45; flex: 0 0 auto; }
    .dcs-now-meta { font-size: 10px; opacity: .45; padding-bottom: 3px; }
    .dcs-now-msg { opacity: .8; padding: 1px 0; }
    .dcs-now-who {
      font-size: 9px; opacity: .6; margin-right: 5px;
      padding: 0 4px; border-radius: 6px; background: rgba(127,127,127,.18);
    }
  `
  document.head.appendChild(style)

  // ── 控件 ──────────────────────────────────────────────────
  const btn = document.createElement('button')
  btn.id = 'dcs-btn'
  btn.type = 'button'
  btn.title = '切换上下文（点击选择）'
  // 图标走 DSH 自带的图标系统（<use href="#dsw-icon-…">），跟旁边的 + 是同一套：
  // 尺寸/明暗/描边都跟着主题走，不用自己画。context-injection =「上下文注入」，字面就对。
  btn.innerHTML =
    '<svg aria-hidden="true"><use href="#dsw-icon-context-injection-outline-medium"></use></svg>' +
    '<span id="dcs-dot"></span>' +
    '<span id="dcs-label">上下文</span>'

  const panel = document.createElement('div')
  panel.id = 'dcs-panel'

  document.body.appendChild(panel)
  // 按钮先挂 body 兜底，再由 mount() 挪进输入框那排
  document.body.appendChild(btn)

  /* ── 落点：输入框工具栏 ──────────────────────────────────────
     找 DSH 那个「+」按钮，它的爹就是工具栏（显式 gap:12px 的 flex 行）。
     为什么不用 class 定位：`GRgSLq_` 是构建期 hash，DSH 一升级就变；
     aria-label 是给人读的，稳得多。
     两条路都不通 → 返回 null → 降级成右下角浮窗，功能不断。 */
  function findToolsRow() {
    // 主路：+ 按钮（中文 aria-label）
    const plus = document.querySelector('button[aria-label*="添加文件或调用指令"]')
    if (plus && plus.parentElement) return { row: plus.parentElement, plus }
    // 备路：从输入框本体往上找它旁边的工具栏
    const ed = document.querySelector('[contenteditable="true"]')
    const card = ed && ed.closest('div[class*="card"]')
    if (card) {
      const rows = card.querySelectorAll('div[class*="tools"], div[class*="row"]')
      for (const r of rows) {
        if (r.querySelector('button')) return { row: r, plus: null }
      }
    }
    return null
  }

  /** 把按钮放进输入框那排；返回落点名字，写进 data-dcs-place 方便自证。 */
  function mount() {
    const hit = findToolsRow()
    if (!hit) {
      // 降级：留在 body 上，走旧的浮动样式
      if (btn.parentElement !== document.body) document.body.appendChild(btn)
      btn.dataset.dcsPlace = 'floating'
      return 'floating'
    }
    if (btn.parentElement === hit.row) {
      btn.dataset.dcsPlace = 'composer'
      return 'composer' // 已经在位就别动（幂等）
    }
    // 插在 + 后面；没有 + 就插最前
    if (hit.plus) {
      if (hit.plus.nextSibling) hit.row.insertBefore(btn, hit.plus.nextSibling)
      else hit.row.appendChild(btn)
    } else {
      hit.row.insertBefore(btn, hit.row.firstChild)
    }
    btn.dataset.dcsPlace = 'composer'
    return 'composer'
  }

  /** 把面板摆到按钮上方（上方放不下就落下方），并按可用空间限高。
      输入框本来就贴着屏幕底部，所以「先量空间再决定往哪弹」是必须的——
      不然面板会有一半钻到视口外面去。 */
  function placePanel() {
    if (panel.dataset.open !== '1') return
    const r = btn.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const pw = panel.offsetWidth || 220
    const pad = 8

    // 横向：贴按钮左边；右边出界就往左推，但别越过左边缘
    let x = r.left
    if (x + pw > vw - pad) x = vw - pw - pad
    if (x < pad) x = pad

    // 纵向：算两头各剩多少，挑大的那头，再把面板限到能装下
    const spaceAbove = r.top - pad * 2
    const spaceBelow = vh - r.bottom - pad * 2
    const above = spaceAbove >= spaceBelow
    const room = Math.max(spaceAbove, spaceBelow)
    panel.style.maxHeight = Math.max(120, Math.min(Math.round(vh * 0.6), room)) + 'px'

    // 限高之后高度会变，得重新量一次才知道真正要占多少
    const ph = panel.offsetHeight || 200
    let y = above ? r.top - ph - pad : r.bottom + pad
    if (y < pad) y = pad
    if (y + ph > vh - pad) y = Math.max(pad, vh - ph - pad)

    panel.style.left = Math.round(x) + 'px'
    panel.style.top = Math.round(y) + 'px'
  }

  // 自证：排查「按钮不见了」时先看 <html data-dcs-mounted>——
  //   有 "1"  = 挂上了（那就是被挡住 / 看不见，别再查注入）
  //   "error" = 脚本抛错了（页面上有红条 #dcs-err）
  //   没有    = 脚本压根没加载（问题在注入那环）
  // 落点另记一笔：data-dcs-place = composer（住进输入框）/ floating（降级浮窗）
  document.documentElement.dataset.dcsMounted = '1'

  let state = {
    active: '',
    available: [],
    drag: true,
    /** 这颗胶囊现在归谁管：config / auto / manual（服务端 /api/state 给的） */
    source: 'config',
    /** 每套上下文声明的时段：[{ name, slots: [{start,end,text}], hasWhen }] */
    schedule: [],
    /** 换了几轮（服务端 /api/state 给的） */
    switchCount: 0,
    /** 上下文文件放在哪（服务端 /api/state 给的绝对路径） */
    contextDir: '',
    /** 四层注入的字符预算（服务端 /api/state 给的；面板里能当场调） */
    maxChars: 6000,
    /** 预算的合法区间，也由服务端给——两边别各写一份数字 */
    minMaxChars: 256,
    maxMaxChars: 20000,
  }
  /** NOW 卡：{ now: {doing,todo,done,board}|null, tail: {messages,sessionId,mtime,error} } */
  let nowCard = { now: null, tail: { messages: [], sessionId: null, mtime: null, error: null } }

  async function api(path, init) {
    const res = await fetch(BASE + path, {
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      ...init,
    })
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
    return res.json()
  }

  /** 这套上下文的时段文字（没声明就返回空串） */
  function whenText(name) {
    const s = (state.schedule || []).find((x) => x.name === name)
    if (!s || !s.slots?.length) return ''
    return s.slots.map((x) => x.text).join(' ')
  }

  /** 现在这颗胶囊归谁管 —— 手动/自动的小标 */
  function sourceBadge() {
    if (state.source === 'manual') return { text: '手动', kind: 'manual' }
    if (state.source === 'auto') return { text: '自动', kind: 'auto' }
    return null
  }

  function render() {
    panel.innerHTML = ''
    const badge = sourceBadge()
    const head = document.createElement('div')
    head.className = 'dcs-head'
    head.innerHTML =
      `<span>上下文${
        badge ? ` <span class="dcs-badge" data-kind="${badge.kind}">${badge.text}</span>` : ''
      }</span><span>${state.available.length} 套</span>`
    panel.appendChild(head)

    if (!state.available.length) {
      const empty = document.createElement('div')
      empty.className = 'dcs-empty'
      empty.textContent = '这个目录下还没有上下文'
      panel.appendChild(empty)
      return
    }

    for (const name of state.available) {
      const item = document.createElement('div')
      item.className = 'dcs-item'
      item.dataset.active = name === state.active ? '1' : '0'
      item.dataset.name = name
      const when = whenText(name)
      item.innerHTML =
        `<span class="dcs-name">${escapeHtml(name)}</span>` +
        `<span style="display:flex;gap:5px;align-items:center;flex:0 0 auto">` +
        (when ? `<span class="dcs-when">${escapeHtml(when)}</span>` : '') +
        (name === state.active ? '<span class="dcs-tag">当前</span>' : '') +
        `</span>`
      item.addEventListener('click', () => switchTo(name, false))
      panel.appendChild(item)
    }

    const sep = document.createElement('div')
    sep.className = 'dcs-sep'
    panel.appendChild(sep)

    const off = document.createElement('div')
    off.className = 'dcs-save'
    off.textContent = state.active ? '关闭注入' : '已关闭'
    off.addEventListener('click', () => switchTo('', true))
    panel.appendChild(off)

    const save = document.createElement('div')
    save.className = 'dcs-save'
    save.innerHTML = '<span>💾</span><span>固定当前（写回配置）</span>'
    save.addEventListener('click', async () => {
      if (!state.active) return
      try {
        await api('/api/switch', { method: 'POST', body: JSON.stringify({ name: state.active, persist: true }) })
        flash(`已固定 ${state.active}`)
      } catch (e) {
        flash('固定失败：' + e.message)
      }
    })
    panel.appendChild(save)

    // ── 手动注入：把「进度 + 必须记得」立刻塞进当前会话（2026-12-08）──
    // 不换会话、不打断；下一轮请求就带上。长会话聊久了按一下，防它忘掉前面的约定。
    const injectBtn = document.createElement('div')
    injectBtn.className = 'dcs-save'
    injectBtn.innerHTML = '<span>📥</span><span>注入一次（进度 + 必须记得）</span>'
    injectBtn.addEventListener('click', async () => {
      try {
        const r = await api('/api/inject', { method: 'POST', body: '{}' })
        flash(`已注入 ${r.chars} 字，下一轮生效`)
      } catch (e) {
        flash('注入失败：' + e.message)
      }
    })
    panel.appendChild(injectBtn)

    // ── 恢复自动：只在手动切开过之后出现 ──────────────────────
    // 你不点它，时间表就一直哑着——这是刻意的，为了不让你刚切过去就被切回来。
    if (state.source === 'manual') {
      const auto = document.createElement('div')
      auto.className = 'dcs-save'
      auto.innerHTML = '<span>🔄</span><span>恢复自动（按时间表）</span>'
      auto.addEventListener('click', async () => {
        try {
          // persist: true —— 顺手把配置里的锁也清掉，否则下次启动又锁回去
          const r = await api('/api/switch', { method: 'POST', body: JSON.stringify({ auto: true, persist: true }) })
          state.active = r.active || ''
          state.source = r.source || 'auto'
          paintButton()
          render()
          flash(r.matched ? '已交给时间表' : '时间表暂无匹配，保持现状')
        } catch (e) {
          flash('失败：' + e.message)
        }
      })
      panel.appendChild(auto)
    }

    // ── 预算：四层合计塞多少字。当场调，下一轮 prompt 就用新值 ──────
    //
    // 为什么不塞进「固定当前」：那是「切哪套」，这是「塞多长」，两件事不搭界。
    // 调预算不改 activeSource，自动挡照常按时间表干活。
    const budget = document.createElement('div')
    budget.className = 'dcs-budget'
    const minC = Number(state.minMaxChars) || 256
    const maxC = Number(state.maxMaxChars) || 20000
    const curC = Number(state.maxChars) || 6000
    budget.innerHTML =
      `<span class="dcs-budget-label">预算</span>` +
      `<input class="dcs-budget-input" type="number" inputmode="numeric" ` +
      `min="${minC}" max="${maxC}" step="100" value="${curC}" ` +
      `aria-label="四层上下文合计字符上限" />` +
      `<span class="dcs-budget-unit">字</span>`
    const budgetInput = budget.querySelector('input')
    const commitBudget = async () => {
      const raw = Number(budgetInput.value)
      if (!Number.isFinite(raw) || String(budgetInput.value).trim() === '') {
        budgetInput.value = String(state.maxChars || 6000)
        flash('预算得是数字')
        return
      }
      try {
        // persist: true —— 顺手写回配置，不然重启又回默认 6000
        const r = await api('/api/budget', {
          method: 'POST',
          body: JSON.stringify({ maxChars: raw, persist: true }),
        })
        state.maxChars = r.maxChars
        budgetInput.value = String(r.maxChars)
        flash(r.clamped ? `已钳到 ${r.maxChars} 字（范围 ${minC}–${maxC}）` : `预算 = ${r.maxChars} 字`)
      } catch (e) {
        budgetInput.value = String(state.maxChars || 6000)
        flash('改预算失败：' + e.message)
      }
    }
    budgetInput.addEventListener('change', commitBudget)
    budgetInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        budgetInput.blur() // 失焦即触发 change → 提交
      }
    })
    panel.appendChild(budget)

    // ── 切换记录 + 文件位置：让用户看得见「换了几轮」「文件在哪」 ──
    const meta = document.createElement('div')
    meta.className = 'dcs-meta'
    meta.innerHTML =
      `<span>↻ 已换 <b>${state.switchCount || 0}</b> 轮</span>` +
      `<span>📁 文件在 <code>${escapeHtml(state.contextDir || '')}</code></span>`
    panel.appendChild(meta)

    // ── NOW 卡：正在做 / 未做完 / 已做完 / 上个会话的尾巴 ──────────
    renderNowCard()
  }

  /** 把进度卡渲染进面板 */
  function renderNowCard() {
    const n = nowCard.now
    const t = nowCard.tail || {}
    const hasAnything =
      n && (n.doing?.length || n.todo?.length || n.done?.length || n.board) || (t.messages?.length)
    if (!hasAnything) return

    const box = document.createElement('div')
    box.className = 'dcs-now'

    // 一行小字：讲清这张卡是什么——它不是附加功能，是「连续会话记忆不断片」
    const hint = document.createElement('div')
    hint.className = 'dcs-now-hint'
    hint.textContent = '记忆卡[主要功能是.连续会话记忆不断片]'
    box.appendChild(hint)

    const section = (title, count, bodyHtml) => {
      const sec = document.createElement('div')
      sec.className = 'dcs-now-sec'
      const h = document.createElement('div')
      h.className = 'dcs-now-h'
      h.innerHTML = `<span>${escapeHtml(title)}</span>${count != null ? `<span class="dcs-now-n">${count}</span>` : ''}`
      sec.appendChild(h)
      const b = document.createElement('div')
      b.className = 'dcs-now-b'
      b.innerHTML = bodyHtml
      sec.appendChild(b)
      box.appendChild(sec)
    }

    const listHtml = (items, mark) =>
      items.map((x) => `<div class="dcs-now-li"><span class="dcs-now-m">${mark}</span><span>${escapeHtml(x)}</span></div>`).join('')

    if (n?.doing?.length) section('正在做', null, escapeHtml(n.doing.join('\n')).replace(/\n/g, '<br>'))
    if (n?.todo?.length) section('未做完', n.todo.length, listHtml(n.todo, '☐'))
    if (n?.done?.length) section('已做完', n.done.length, listHtml(n.done, '☑'))
    if (n?.board) section('黑板', null, escapeHtml(n.board).replace(/\n/g, '<br>'))

    if (t.messages?.length) {
      const when = t.mtime ? new Date(t.mtime).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''
      const head = when ? `${when} · ${t.messages.length} 条` : `${t.messages.length} 条`
      section(
        '上个会话的尾巴',
        null,
        `<div class="dcs-now-meta">${escapeHtml(head)}</div>` +
          t.messages
            .map((m) => {
              const who = m.role === 'user' ? '你' : '我'
              return `<div class="dcs-now-msg"><span class="dcs-now-who">${who}</span>${escapeHtml((m.text || '').replace(/\s+/g, ' ').slice(0, 160))}</div>`
            })
            .join(''),
      )
    }

    panel.appendChild(box)
  }

  let flashTimer = null
  let flashEl = null
  /** 按钮旁边冒一句短话，1.6 秒后自己消失（按钮只有 28px，写不下文字）。 */
  function flash(text) {
    if (!flashEl) {
      flashEl = document.createElement('div')
      flashEl.id = 'dcs-flash'
      document.body.appendChild(flashEl)
    }
    flashEl.textContent = text
    const r = btn.getBoundingClientRect()
    flashEl.style.left = Math.round(r.left) + 'px'
    flashEl.style.top = Math.round(r.top - 28) + 'px'
    flashEl.dataset.show = '1'
    clearTimeout(flashTimer)
    flashTimer = setTimeout(() => {
      flashEl.dataset.show = '0'
    }, 1600)
  }

  function paintButton() {
    const label = btn.querySelector('#dcs-label')
    const b = sourceBadge()
    // 标签现在只在降级浮窗里显示（输入框那排 28px 塞不下），但 title 一直有用。
    // brief 里已经带了「· 自动/手动」，就别再拼一次来源——之前拼重了。
    const brief = state.active ? state.active + (b ? ` · ${b.text}` : '') : '关'
    if (label) label.textContent = brief
    btn.dataset.off = state.active ? '0' : '1'
    btn.title = state.active ? `上下文：${brief}　点击切换` : '上下文注入已关闭，点击选择'
  }

  async function refresh(withNow = false) {
    try {
      const s = await api('/api/state')
      state.active = s.active || ''
      state.available = s.available || []
      state.source = s.source || 'config'
      state.schedule = Array.isArray(s.schedule) ? s.schedule : []
      // 换了几轮 + 文件放哪（面板底部那两行靠它们）
      state.switchCount = Number(s.switchCount) || 0
      state.contextDir = s.contextDir || ''
    } catch {
      state.active = ''
      state.available = []
      state.source = 'config'
      state.schedule = []
      state.switchCount = 0
      state.contextDir = ''
    }
    // NOW 卡单独拉：失败不影响切换功能。
    // 只有面板开着（或明确要求）才拉——它每次都要尾读会话文件 + 解 zstd，
    // 原来每 5 秒无条件拉一次，等于让宿主主线程替每个标签页白跑一遍同步 IO。
    if (withNow || panel.dataset.open === '1') {
      try {
        const n = await api('/api/now')
        nowCard = { now: n.now || null, tail: n.tail || { messages: [] } }
      } catch {
        nowCard = { now: null, tail: { messages: [] } }
      }
    }
    paintButton()
    if (panel.dataset.open === '1') render()
  }

  async function switchTo(name, persist) {
    try {
      const r = await api('/api/switch', {
        method: 'POST',
        body: JSON.stringify({ name, persist: Boolean(persist) }),
      })
      state.active = r.active || ''
      state.available = r.available || state.available
      // 服务端会说这次是谁定的（手动点 → 'manual'，自动挡 → 'auto'）
      if (r.source) state.source = r.source
      paintButton()
      render()
      flash(name ? `→ ${name}` : '已关闭')
    } catch (e) {
      flash('失败：' + e.message)
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
  }

  // ── 交互 ──────────────────────────────────────────────────
  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    const open = panel.dataset.open === '1'
    panel.dataset.open = open ? '0' : '1'
    if (!open) {
      render()          // 先填内容，量得到真实高度
      placePanel()      // 再摆位置
      refresh(true)     // 打开面板才拉 NOW 卡
    }
  })

  panel.addEventListener('click', (e) => e.stopPropagation())
  document.addEventListener('click', () => {
    panel.dataset.open = '0'
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') panel.dataset.open = '0'
  })
  // 窗口尺寸变了，开着就重新摆一次
  window.addEventListener('resize', placePanel)

  // ── 启动 ──────────────────────────────────────────────────
  mount()

  /* 兜底：输入框那块是 React 管的，重渲染偶尔会把它不认识的节点冲掉。
     实测（2026-11-27）往工具栏塞节点、打字触发重渲染后都还在，但仍然留一道保险：
     守着 body 子树，发现按钮不在工具栏里就塞回去；连着三次塞不回去就认输（转浮窗）。 */
  let missCount = 0
  let obsTimer = null
  const observer = new MutationObserver(() => {
    if (obsTimer) return
    obsTimer = setTimeout(() => {
      obsTimer = null
      const seated = btn.isConnected && btn.parentElement && btn.parentElement !== document.body
      if (seated) return // 好好待在工具栏里，什么都不用做
      if (mount() === 'composer') missCount = 0
      else if (++missCount >= 3) observer.disconnect() // 连着三次都只能浮窗，就别再空跑了
    }, 300)
  })
  try {
    observer.observe(document.body, { childList: true, subtree: true })
  } catch {}

  refresh()
  // 轻量轮询，别的入口切了之后按钮能跟上。
  // 12 秒一次、只拉 /api/state；NOW 卡等面板打开时再拉。
  setInterval(() => refresh(false), 12000)
  } catch (e) {
    // 挂不上时留证据：红条 + <html data-dcs-mounted="error">
    try {
      document.documentElement.dataset.dcsMounted = 'error'
      const d = document.createElement('div')
      d.id = 'dcs-err'
      d.textContent = 'context-switch UI 出错: ' + (e && e.message ? e.message : String(e))
      Object.assign(d.style, {
        position: 'fixed', top: '0', left: '0', zIndex: '2147483647',
        background: '#dc2626', color: '#fff', font: '12px/1.5 monospace',
        padding: '4px 10px', borderRadius: '0 0 6px 0', maxWidth: '80vw',
      })
      document.body.appendChild(d)
      setTimeout(() => d.remove(), 10000)
    } catch {}
    // 也让控制台留个完整堆栈
    console.error('[context-switch] UI 挂载失败', e)
  }
})()
