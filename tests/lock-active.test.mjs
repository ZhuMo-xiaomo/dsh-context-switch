// lock-active.test.mjs —— 1.2.0 加的「跨重启锁」。
//
// 背景：`active` 单独存在时只是「初值」，启动后 autoTick() 第一拍就按时间表覆盖它。
// 加 lockActive 让它真能锁住。这块契约四条，全在这钉死：
//   1. 不配 lockActive → 行为跟以前一模一样（默认 false）
//   2. 配了就必须真读出来——resolveConfig 是**显式白名单**，漏一行就静默失效
//   3. lockActive: true → 启动直接进 manual，自动挡闭嘴
//   4. `active` 为空也锁（锁空 = 永远不注入，也是一种有效状态）

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig, initialActiveSource } from '../lib/index.js'

// ── 1. 默认值：不配就是旧行为 ────────────────────────────────

test('resolveConfig：不配 lockActive → 默认 false（旧行为不变）', () => {
  const cfg = resolveConfig({ active: 'night' })
  assert.equal(cfg.lockActive, false)
})

test('resolveConfig：空对象也有 lockActive 字段', () => {
  const cfg = resolveConfig({})
  assert.equal(cfg.lockActive, false)
  assert.equal(cfg.active, '')
})

// ── 2. 白名单：真能读出来（漏了这行，下面全绿也没用）──────────

test('resolveConfig：lockActive: true 必须真读出来', () => {
  const cfg = resolveConfig({ active: 'night', lockActive: true })
  assert.equal(cfg.lockActive, true)
})

test('resolveConfig：lockActive: 1 → true（Boolean 强转）', () => {
  assert.equal(resolveConfig({ lockActive: 1 }).lockActive, true)
})

test('resolveConfig：lockActive: false → false', () => {
  assert.equal(resolveConfig({ lockActive: false }).lockActive, false)
})

// ── 3. 启动判定：锁了就别让自动挡碰 ──────────────────────────

test('initialActiveSource：lockActive + 具体名字 → manual', () => {
  const cfg = resolveConfig({ active: 'night', lockActive: true })
  assert.equal(initialActiveSource(cfg), 'manual')
})

test('initialActiveSource：只锁不点名（active 空）→ 也是 manual', () => {
  // 锁空 = 永远不注入，是「关闭注入」按钮持久化之后的样子
  const cfg = resolveConfig({ active: '', lockActive: true })
  assert.equal(initialActiveSource(cfg), 'manual')
})

test('initialActiveSource：不配锁 → config（交回 autoTick）', () => {
  const cfg = resolveConfig({ active: 'night' })
  assert.equal(initialActiveSource(cfg), 'config')
})

test('initialActiveSource：锁着但名字不存在 → 仍 manual（不偷偷放开）', () => {
  // 名字写错是配置错误，不该让自动挡「趁虚而入」换一套——宁可什么都不注入
  const cfg = resolveConfig({ active: '不存在的名字', lockActive: true })
  assert.equal(initialActiveSource(cfg), 'manual')
})

// ── 4. 边界 ────────────────────────────────────────────────

test('initialActiveSource：null / undefined 不炸，回落到 config', () => {
  assert.equal(initialActiveSource(null), 'config')
  assert.equal(initialActiveSource(undefined), 'config')
})

test('initialActiveSource：直接给个裸对象也认', () => {
  assert.equal(initialActiveSource({ lockActive: true }), 'manual')
  assert.equal(initialActiveSource({ lockActive: false }), 'config')
})
