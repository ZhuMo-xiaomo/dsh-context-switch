# Changelog

本文件记录 dsh-context-switch 的所有重要变更。
格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

---

## [1.3.0] — 2026-12-08

### Added

**静默注入**：把「当前进度 + 必须记得」注进 system prompt——不写会话、不进交流框、不触发回复。

- **定时**：`timedInject`（默认关）/ `injectIntervalMs`（默认 30 分钟，最小 30 秒）
- **手动**：面板「📥 注入一次」按钮 + `POST /dsh-context-switch/api/inject`
- **内容**：最新的 NOW 卡正文（每次注入重新读，不缓存）+ 从当前会话里捞的「约束/承诺/情绪」句子
- **唤醒**：`injectWake`（默认 false）；true 时补一枪 `followup` 让模型立刻看到（会多一轮回复）

### Changed

注入走 `ctx.systemPrompt` 而不是 `agent.inject()`：后者会进会话消息，UI 直接把它渲染在交流框里
（实测两次，`messages[N]: missing field role` 也踩过——`agent.inject()` / `followup()` 的签名都要求完整 `UserMessage`）。

## [1.2.4] — 2026-12-04

### Added

补显示元数据：`locale/zh.json`（标题「上下文切换」）、`locale/en.json`、`icon.svg`（36×36，两张错位卡+回环箭头）。
`package.json` 的 `exports` 加 `./locale/*.json`、`./icon`，`files` 同步。

原来没有这些，插件页只能回退成包名，容易让人以为「没装上」。

## [1.2.3] — 2026-12-04

### Security

**写端点没有围栏，任意网页可跨站触发切换。**

`/api/switch`、`/api/budget` 走 `webServer.register` 的 exact 路由，不经过 DSH `/api` 的 token 围栏：
实测核心端点不带 token 回 401，这两条回 200。浏览器里任意页面都能用 `text/plain` 的简单 POST
切上下文，带 `persist: true` 还能改写 profile 的 `cordis.patch.yml`。

两个写端点现在先过 `mutatingRequestOk()`：`Origin` 必须与 `Host` 同源（`Origin: null` 拒绝），
`Content-Type` 必须是 `application/json`。不带 `Origin` 的本机进程（curl 等）仍放行——
同一用户权限，挡不住也不假装挡得住。详见 [PATCHES.md](PATCHES.md)。

### Fixed

- `dshHome` 原来写死 `homedir()/.dsh`，设置 `$DSH_HOME` 的镜像/独立 profile 读不到真实会话；改认 `$DSH_HOME`
- `clamped` 误报：预算没被钳也报「已钳」
- 切换计数只在 persist 成功后 +1（原来失败也算）
- 轮询从 5s 降到 12s，且只在打开面板时拉 tail
- 清掉 `parseNow` 死代码

### Tests

新增 `tests/auth.test.mjs`（11 条）与 `tests/dsh-home.test.mjs`；合计 97 条全过。

---

## [1.2.2] — 2026-12-02

### Fixed

**`readTailLines` 号称「尾读」，实际把整个会话文件全读进内存。**

`now-card.mjs` 的模块头注释和 README 都写「只读尾部几十 KB」「全量解 12 MB 是浪费，而且会卡死主进程」，
但代码是：

```js
const buf = (() => {
  const fd = readFileSync(file) // 小文件直接全读更简单；大文件才需要尾读
  return fd
})()
```

`readFileSync(file)` 不带范围参数 = **整个文件读进内存**，`maxBytes` 只影响后面的 `subarray`。
`~/.dsh/sessions` 里有 50 MB 的会话文件，一次 `/api/now` 就可能把它整个读进来。

改成 `openSync` + `readSync(fd, buf, 0, want, start)` 只读尾部那一段，`closeSync` 兜在 `finally`。

### Changed

**`maxChars` 在配置文件层也钳到 256–20000。**

之前只有面板入口（`clampMaxChars()`）钳上限；直接写 `cordis.patch.yml` 的 `maxChars: 999999`
会被 `resolveConfig()` 照单全收（那里只有 `Math.max(256, …)` 一道下限），prompt 直接撑爆、模型报超长。

### Docs

审计时发现三处「文档写了、代码没做」，全部对齐到代码实际行为：

| 项 | 文档原来写的 | 代码实际 |
|---|---|---|
| `autoSwitch` | 默认 `false` | 默认 **`true`**（不写就是开） |
| `applyToActiveSession` | 「只对激活中的会话生效」 | `true` = **不限制**；`false` = 只在无历史会话注入 |
| `maxChars` | 范围 256–20000（没说配置层管不管） | 现在配置层也钳 |

`applyToActiveSession` 的语义和名字是反的——**只补注释、不改行为**（改成名副其实会翻掉现有配置的语义，另议）。

### Tests

78 → **84 条**，新增 6 条：

- `resolveConfig` 上下限钳制 3 条（超上限 → 20000 / 低于下限 → 256 / 区间内原样含边界）
- `readLastSessionTail` 尾读 3 条（多帧全读 / `maxBytes` 只够尾部时前面拿不到 / `maxBytes` 装不下帧头时空结果不炸）

---

## [1.2.1] — 2026-12-01

### Fixed

**上下文超预算时会被「静默清空」——整层文件超过预算，四层全被丢光，注入变成空字符串。**

#### 症状

插件看起来正常：进程在跑、日志安静、面板照常能开。
**但 system prompt 里一个字都没有** —— 模型不知道自己在哪个上下文、手头有什么活、上次聊到哪。
它表现得像失忆，而你不会想到是上下文插件的问题。

#### 触发条件

单层文件自己就超过 `maxChars`（默认 6000 字符）。比如 `NOW.md` 是手动维护的，
越写越长，写着写着过 6000 就中招。

#### 原因

超预算时的降级逻辑是**整层丢弃**：

```js
// 旧代码
for (let i = layers.length - 1; i >= 0 && total > maxChars; i--) {
  total -= layers[i].text.length + 24
  dropped.unshift(layers[i].key)
  layers.splice(i, 1)          // ← 整层删掉，不截断层内内容
}
```

预算装不下时从低优先级往外砍，这个设计本身是对的（`RULES → INDEX → TODO → NOW`）。
问题是它**一路砍到底**：只剩最有价值的那层、而它自己还超时，也照样丢。
`layers` 被清空 → 返回空字符串 → 什么都不注入。

更糟的是**调用方只在「目录不存在」时打警告**：

```js
if (r.empty && !nowText) {
  if (!existsSync(...)) ctx.logger?.warn?.(`上下文「${active}」不存在`)
  return ''                   // ← 超预算时目录明明在，所以这句什么都不说
}
```

超预算和目录不存在被混成了同一句判断。于是**该喊的时候一声不吭**。

#### 修复

最高优先级那层不再丢弃，改成**截断**：

```js
for (let i = layers.length - 1; i >= 0 && total > maxChars; i--) {
  if (i === 0) {
    // 留出 header 和层标记的固定开销，剩下的给正文
    const headerReserve = 96
    const budget = Math.max(0, maxChars - headerReserve)
    layers[0].text = layers[0].text.slice(0, budget) + '\n…（超预算，已截断）'
    truncated = true
    break
  }
  total -= layers[i].text.length + 24
  dropped.unshift(layers[i].key)
  layers.splice(i, 1)
}
```

注入出去的样子：

```text
【当前上下文：work】（NOW 超长，已截断）
<!-- ctx:NOW -->
【现在】
……（前面能放下的部分）
…（超预算，已截断）
```

#### 行为变化

| 输入 | 1.2.0 | 1.2.1 |
|---|---|---|
| NOW 单层 7000 字符 | **空** | 5978 字符 + 截断标记 |
| NOW 7000 + TODO 100 | **空** | 丢 TODO，截断 NOW |
| 三层全塞 20000 | **空** | 6031 字符 |
| 预算 256（极窄） | **空** | 234 字符 |
| 正常（总量 < 预算） | 正常 | 不变 |

#### 新增

- `buildContextBlock()` 返回值增加 `truncated: boolean`。四个返回分支现在都带
  `dropped` / `truncated` / `empty` 三个键，调用方不用猜。
- 截断时 header 里写明「（`KEY` 超长，已截断）」，被砍掉的层照旧点名
  「（预算不足，已省略：INDEX、RULES）」。
- 「四层都是空的」与「没有这个上下文」改为两种不同的警告，不再混为一谈。

#### 说明

`maxChars` 是**软预算**，不是硬上限。它是防膨胀的护栏，header 和层标记的固定开销省不掉，
极窄预算（如 256）下可能超出几十个字符 —— 那点量对 token 没有意义，
不值得为它把正文再剁掉一截。

#### 测试

新增 `tests/context-block.test.mjs`，**16 条断言**：

- **A 组（4 条）** 专门盯这个洞：单层超预算不许清空、只丢低优先级层、
  三层全塞爆仍有内容、极窄预算也不放弃
- **B 组（3 条）** 盯预算边界：正常预算守住、极窄预算允许小幅超出但有上限、预算够大时一点不截
- **C 组（7 条）** 回归老行为：四层齐全、顺序固定、略超时只丢层不截断、标记注释还在、
  空目录 / 空文件 / 不存在的目录都正确返回 `empty`
- **D 组（2 条）** 盯返回结构：四个分支键齐全、`dropped` 顺序正确

**变异验证**：把修复那块代码删掉 → **11 pass / 5 fail**（A1~A4 + B2 全红）；
恢复后 16/16 绿。断言是活的，不是摆设。

#### 为什么之前没发现

`tests/budget.test.mjs` 只测 `clampMaxChars()`（面板输入钳制），
**`buildContextBlock()` 一条测试都没有**。这个函数是插件最核心的组装逻辑，
却一直是裸奔的 —— 直到这次有用户问「用久了会不会变慢」，顺着实测才挖出来。

---

## [1.2.0] — 2026-11-29

### Added

- **跨重启锁 `lockActive`**：`active` 原来只是「初值」不是「决定」，重启就会被时段表覆盖。
  现在可以显式锁死当前上下文，默认关（旧行为一字节不变）。
- **面板上当场调预算**：`POST /dsh-context-switch/api/budget`，
  `clampMaxChars()` 把输入钳在 256–20000 之间，非法值回退不炸。

---

## [1.1.0] — 2026-11-28

### Added

- 进度卡（正在做 / 未做完 / 已做完 / 黑板）跟上下文走
- 切换计数（`switch-count.mjs`）
- 三种切法：手动 / 面板 / 自动挡（按 `WHEN.md` 时段）

---

[1.2.1]: https://github.com/ZhuMo-xiaomo/dsh-context-switch/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/ZhuMo-xiaomo/dsh-context-switch/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/ZhuMo-xiaomo/dsh-context-switch/releases/tag/v1.1.0
