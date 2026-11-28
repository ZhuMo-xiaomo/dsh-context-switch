// schedule.mjs —— 自动挡的时段判断，全锁在这些测试里。
//
// 这块最容易坏的地方不是「算错」，是「文件写歪了会不会炸」：
// WHEN.md 是给人手写的，横线、波浪号、中文「至」、全角冒号都有人用。
// 所以每条容错分支都单独钉一个用例。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fmtClock, parseWhen, inSlot, listSchedule, pickBySchedule } from '../lib/schedule.mjs'

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'dcs-schedule-'))
  return root
}

function clean(root) {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* 临时目录删不掉不算测试失败 */
  }
}

/** 造一套上下文目录：name/ 下放 NOW.md（必需）+ 可选 WHEN.md */
function makeCtx(root, name, whenText) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'NOW.md'), '# now\n', 'utf8')
  if (whenText != null) writeFileSync(join(dir, 'WHEN.md'), whenText, 'utf8')
  return dir
}

// ── fmtClock ──────────────────────────────────────────────

test('fmtClock：边界值补零', () => {
  assert.equal(fmtClock(0), '00:00')
  assert.equal(fmtClock(1320), '22:00')
  assert.equal(fmtClock(1439), '23:59')
})

test('fmtClock：负数当 0，字符串能转', () => {
  assert.equal(fmtClock(-5), '00:00')
  assert.equal(fmtClock('1320'), '22:00')
  assert.equal(fmtClock(null), '00:00')
})

// ── parseWhen：分隔符 ─────────────────────────────────────

test('parseWhen：普通横线', () => {
  const r = parseWhen('## 时段\n22:00-06:00')
  assert.equal(r.ok, true)
  assert.equal(r.slots.length, 1)
  assert.deepEqual(r.slots[0], { start: 1320, end: 360, text: '22:00-06:00' })
})

test('parseWhen：波浪号也认', () => {
  const r = parseWhen('## 时段\n22:00~06:00')
  assert.equal(r.ok, true)
  assert.equal(r.slots[0].start, 1320)
  assert.equal(r.slots[0].end, 360)
})

test('parseWhen：中文「至」和「到」都认', () => {
  const a = parseWhen('## 时段\n22:00至06:00')
  assert.equal(a.ok, true)
  assert.equal(a.slots[0].text, '22:00-06:00')

  const b = parseWhen('## 时段\n06:00到22:00')
  assert.equal(b.ok, true)
  assert.equal(b.slots[0].text, '06:00-22:00')
})

test('parseWhen：全角冒号也认', () => {
  const r = parseWhen('## 时段\n22：00-06：00')
  assert.equal(r.ok, true)
  assert.equal(r.slots[0].text, '22:00-06:00')
})

test('parseWhen：多行写多个时段', () => {
  const r = parseWhen('## 时段\n06:00-12:00\n13:00-18:00')
  assert.equal(r.ok, true)
  assert.equal(r.slots.length, 2)
  assert.equal(r.slots[0].text, '06:00-12:00')
  assert.equal(r.slots[1].text, '13:00-18:00')
})

// ── parseWhen：容错（最重要的一组）────────────────────────

test('parseWhen：空内容不抛，ok 为 false', () => {
  assert.deepEqual(parseWhen(''), { slots: [], ok: false })
  assert.deepEqual(parseWhen(null), { slots: [], ok: false })
  assert.deepEqual(parseWhen('   \n  '), { slots: [], ok: false })
})

test('parseWhen：写歪的时段不抛，只是不收录', () => {
  const r = parseWhen('## 时段\n晚上到早上')
  assert.equal(r.ok, false)
  assert.deepEqual(r.slots, [])
})

test('parseWhen：越界时间（25:00）不收录', () => {
  const r = parseWhen('## 时段\n25:00-06:00')
  assert.equal(r.ok, false)
})

// ── inSlot：跨午夜是核心 ──────────────────────────────────

test('inSlot：跨午夜区间（22:00-06:00）', () => {
  const slot = { start: 1320, end: 360 }
  assert.equal(inSlot(0, slot), true, '凌晨 0:00 该在区间内')
  assert.equal(inSlot(300, slot), true, '凌晨 5:00 该在区间内')
  assert.equal(inSlot(700, slot), false, '上午 11:40 不该在')
  assert.equal(inSlot(1320, slot), true, '22:00 是起点，算在')
})

test('inSlot：普通区间（06:00-22:00）', () => {
  const slot = { start: 360, end: 1320 }
  assert.equal(inSlot(600, slot), true)
  assert.equal(inSlot(360, slot), true, '起点算在')
  assert.equal(inSlot(1319, slot), true)
  assert.equal(inSlot(1320, slot), false, '终点不算在')
  assert.equal(inSlot(0, slot), false)
})

// ── listSchedule / pickBySchedule：真读目录 ───────────────

test('listSchedule：读到 WHEN.md 的时段', () => {
  const root = makeRoot()
  try {
    makeCtx(root, 'day', '## 时段\n06:00-22:00')
    makeCtx(root, 'night', '## 时段\n22:00-06:00')
    const all = listSchedule(root)
    assert.equal(all.length, 2)
    const day = all.find((x) => x.name === 'day')
    const night = all.find((x) => x.name === 'night')
    assert.equal(day.hasWhen, true)
    assert.equal(day.slots[0].text, '06:00-22:00')
    assert.equal(night.slots[0].text, '22:00-06:00')
  } finally {
    clean(root)
  }
})

test('listSchedule：没有 WHEN.md 的上下文 hasWhen 为 false', () => {
  const root = makeRoot()
  try {
    makeCtx(root, 'plain', null)
    const all = listSchedule(root)
    assert.equal(all.length, 1)
    assert.equal(all[0].hasWhen, false)
    assert.deepEqual(all[0].slots, [])
  } finally {
    clean(root)
  }
})

test('pickBySchedule：23 点命中 night，不命中 day', () => {
  const root = makeRoot()
  try {
    makeCtx(root, 'day', '## 时段\n06:00-22:00')
    makeCtx(root, 'night', '## 时段\n22:00-06:00')
    const at23 = pickBySchedule(root, new Date(2026, 10, 28, 23, 0, 0))
    assert.equal(at23.matched, true)
    assert.equal(at23.name, 'night')
    assert.equal(at23.slot, '22:00-06:00')
  } finally {
    clean(root)
  }
})

test('pickBySchedule：中午 12 点命中 day', () => {
  const root = makeRoot()
  try {
    makeCtx(root, 'day', '## 时段\n06:00-22:00')
    makeCtx(root, 'night', '## 时段\n22:00-06:00')
    const at12 = pickBySchedule(root, new Date(2026, 10, 28, 12, 0, 0))
    assert.equal(at12.matched, true)
    assert.equal(at12.name, 'day')
  } finally {
    clean(root)
  }
})

test('pickBySchedule：空目录 → matched false，不抛', () => {
  const root = makeRoot()
  try {
    const r = pickBySchedule(root, new Date(2026, 10, 28, 12, 0, 0))
    assert.equal(r.matched, false)
    assert.equal(r.name, null)
    assert.deepEqual(r.all, [])
  } finally {
    clean(root)
  }
})

test('pickBySchedule：目录根本不存在也不抛', () => {
  const r = pickBySchedule(join(tmpdir(), 'dcs-nonexistent-' + Date.now()))
  assert.equal(r.matched, false)
})
