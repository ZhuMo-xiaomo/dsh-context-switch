// context-block.test.mjs —— buildContextBlock()：组装四层、超预算怎么砍。
//
// 这文件是补的。原来 buildContextBlock 一条测试都没有（budget.test.mjs 只测
// clampMaxChars 那个面板输入钳制），所以 2026-12-01 那个 bug 一直没人发现：
//
//   NOW.md 单层写到 7000 字符 → 四层全被「整层丢弃」丢光 → 返回空字符串
//   → 上下文**静默消失**；而调用方只在「目录不存在」时 warn，
//     所以一个字的提示都没有，用户会以为是 DSH 坏了。
//
// 核心约定（改代码必须守住）：
//   A. 有内容就绝不返回空 —— 砍到最后一定要给最高优先级那层留一截
//   B. 低优先级先走，NOW 最后
//   C. 真截断了要如实标记（truncated + header 里写明），不能悄悄砍
//   D. 空目录 / 空文件才是真的空（empty: true）

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { buildContextBlock } from '../lib/index.js'

const LAYER_FILES = ['NOW.md', 'TODO.md', 'index.md', 'RULES.md']

/** 造一个临时上下文目录：{ 'NOW.md': 500 } 这种 */
function makeCtx(files) {
  const root = mkdtempSync(join(tmpdir(), 'ctxblock-'))
  const dir = join(root, 'c')
  mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files || {})) {
    // 数字 = 造那么多字符的填充；字符串 = 原样写
    writeFileSync(join(dir, name), typeof content === 'number' ? 'x'.repeat(content) : content, 'utf8')
  }
  return {
    root,
    name: 'c',
    cleanup() {
      try {
        rmSync(root, { recursive: true, force: true })
      } catch {}
    },
  }
}

function build(files, maxChars = 6000) {
  const c = makeCtx(files)
  try {
    return buildContextBlock(c.root, c.name, maxChars)
  } finally {
    c.cleanup()
  }
}

// ─────────────────────────────────────────────────────────────
// A. 修好的那个洞：单层超预算不许把上下文清空
// ─────────────────────────────────────────────────────────────

test('A1 单层超预算：不清空，改截断（这是 2026-12-01 修的 bug）', () => {
  const r = build({ 'NOW.md': 7000 })
  assert.equal(r.empty, false, 'NOW 自己 7000 > 上限 6000 —— 修好了就不该是空的')
  assert.ok(r.text.length > 0, '必须有内容')
  assert.equal(r.truncated, true, '真截断了就要标记出来')
  assert.deepEqual(r.dropped, [], '最高优先级那层不许出现在 dropped 里')
  assert.match(r.text, /超预算，已截断/, '正文尾巴上要留痕迹')
  assert.match(r.text, /超长，已截断/, 'header 里也要写明')
})

test('A2 单层超预算 + 低优先级层：只丢低优先级，NOW 留下', () => {
  const r = build({ 'NOW.md': 7000, 'TODO.md': 100 })
  assert.equal(r.empty, false)
  assert.equal(r.truncated, true)
  assert.deepEqual(r.dropped, ['TODO'], '只该丢 TODO')
  assert.match(r.text, /【现在】/, 'NOW 的内容必须在')
  assert.doesNotMatch(r.text, /【手头】/, 'TODO 被丢了就不该出现')
})

test('A3 三层全塞爆：还是有内容，不空', () => {
  const r = build({ 'NOW.md': 8000, 'TODO.md': 6000, 'RULES.md': 6000 })
  assert.equal(r.empty, false)
  assert.equal(r.truncated, true)
  assert.ok(r.text.length > 100, '至少得有一段能看')
  assert.match(r.text, /【现在】/)
})

test('A4 直接调 buildContextBlock 传极窄预算（256）：也不许空', () => {
  const r = build({ 'NOW.md': 7000 }, 256)
  assert.equal(r.empty, false, '256 也能给出一截，不能直接放弃')
  assert.ok(r.text.length > 0)
  assert.equal(r.truncated, true)
})

// ─────────────────────────────────────────────────────────────
// B. 预算是软的：护栏不是硬墙
// ─────────────────────────────────────────────────────────────

test('B1 截断后不超过预算 —— 正常预算下应当守住', () => {
  const r = build({ 'NOW.md': 7000 }, 6000)
  assert.ok(
    r.text.length <= 6000,
    `6000 预算下不该超出，实际 ${r.text.length}`,
  )
})

test('B2 极窄预算允许小幅超出（软预算，但要有上限）', () => {
  // maxChars 是「防膨胀护栏」，不是硬上限：header/标记的固定开销省不掉。
  const narrow = [256, 1000]
  for (const maxChars of narrow) {
    const r = build({ 'NOW.md': 3000, 'TODO.md': 3000, 'INDEX.md': 3000, 'RULES.md': 3000 }, maxChars)
    assert.equal(r.empty, false)
    assert.ok(
      r.text.length <= maxChars * 1.02,
      `${maxChars} 预算下超得太多：${r.text.length}`,
    )
  }
})

test('B3 预算足够大时一点都不截', () => {
  const r = build({ 'NOW.md': 7000 }, 20000)
  assert.equal(r.truncated, false)
  assert.deepEqual(r.dropped, [])
  assert.ok(r.text.length > 7000, '7000 字正文得原样都在')
  assert.ok(r.text.length < 7100, '别偷偷加东西：只在正文外多一层 header + 标记')
  assert.doesNotMatch(r.text, /已截断/, '没截断就不该出现截断字样')
})

// ─────────────────────────────────────────────────────────────
// C. 老行为不能改坏（回归）
// ─────────────────────────────────────────────────────────────

test('C1 正常情况：四层都在，一个都不丢', () => {
  const r = build({
    'NOW.md': '现状',
    'TODO.md': '待办',
    'index.md': '目录',
    'RULES.md': '规矩',
  })
  assert.equal(r.empty, false)
  assert.deepEqual(r.dropped, [])
  assert.equal(r.truncated, false)
  for (const tag of ['【现在】', '【手头】', '【目录】', '【规则】']) {
    assert.ok(r.text.includes(tag), `缺了 ${tag}`)
  }
  assert.ok(r.text.startsWith('【当前上下文：c】'), 'header 在最前面')
})

test('C2 层顺序固定 NOW → TODO → INDEX → RULES', () => {
  const r = build({ 'NOW.md': 'a', 'TODO.md': 'b', 'index.md': 'c', 'RULES.md': 'd' })
  const order = ['【现在】', '【手头】', '【目录】', '【规则】'].map((t) => r.text.indexOf(t))
  for (let i = 1; i < order.length; i++) {
    assert.ok(order[i] > order[i - 1], '顺序乱了')
  }
})

test('C3 略超预算：从低优先级往外砍，NOT 截断', () => {
  const r = build({ 'NOW.md': 3000, 'TODO.md': 2000, 'index.md': 1500, 'RULES.md': 500 })
  assert.equal(r.truncated, false, '能靠丢层解决就别截断')
  assert.deepEqual(r.dropped, ['INDEX', 'RULES'])
  assert.equal(r.empty, false)
  assert.match(r.text, /预算不足，已省略：INDEX、RULES/)
})

test('C4 标记注释都在（别的工具靠它定位）', () => {
  const r = build({ 'NOW.md': 'a', 'TODO.md': 'b' })
  assert.match(r.text, /<!-- ctx:NOW -->/)
  assert.match(r.text, /<!-- ctx:TODO -->/)
})

test('C5 空目录：empty 为真，text 为空', () => {
  const c = makeCtx({})
  try {
    const r = buildContextBlock(c.root, c.name, 6000)
    assert.equal(r.empty, true)
    assert.equal(r.text, '')
    assert.equal(r.truncated, false)
  } finally {
    c.cleanup()
  }
})

test('C6 文件存在但全空：也是 empty（调用方会据此发「四层都是空的」警告）', () => {
  const r = build({ 'NOW.md': '   ', 'TODO.md': '' })
  assert.equal(r.empty, true)
  assert.equal(r.text, '')
})

test('C7 一条内容都没有的上下文（目录都不存在）：empty', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctxblock-none-'))
  try {
    const r = buildContextBlock(root, 'nope', 6000)
    assert.equal(r.empty, true)
    assert.equal(r.text, '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ─────────────────────────────────────────────────────────────
// D. 返回值结构：每个分支都要有同样的键
// ─────────────────────────────────────────────────────────────

test('D1 所有返回分支都带 dropped / truncated / empty', () => {
  const cases = [
    {}, // 空
    { 'NOW.md': 'x' }, // 正常
    { 'NOW.md': 7000 }, // 截断
    { 'NOW.md': 3000, 'TODO.md': 2000, 'index.md': 1500, 'RULES.md': 500 }, // 丢层
  ]
  for (const files of cases) {
    const r = build(files)
    assert.ok(Array.isArray(r.dropped), 'dropped 得是数组')
    assert.equal(typeof r.truncated, 'boolean', 'truncated 得是布尔')
    assert.equal(typeof r.empty, 'boolean', 'empty 得是布尔')
  }
})

test('D2 dropped 的顺序 = 被砍的先后（越靠后越先被砍）', () => {
  const r = build({ 'NOW.md': 3000, 'TODO.md': 3000, 'index.md': 3000, 'RULES.md': 3000 }, 9200)
  // 总 12000 + 标记 > 9200，只砍一层 RULES 就够
  assert.deepEqual(r.dropped, ['RULES'])
})

console.log('\n=== context-block 测试全部通过 ===\n')
