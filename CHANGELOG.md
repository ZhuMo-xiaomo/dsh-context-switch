# Changelog

本文件记录 dsh-context-switch 的所有重要变更。
格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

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
