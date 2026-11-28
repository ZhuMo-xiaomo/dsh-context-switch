// switch-count.mjs —— 新加的「换了几轮」。
//
// 这块的契约只有三条，全在这钉死：
//   1. 文件不存在 → 0（不是报错，也不是 undefined）
//   2. 文件坏了 → 0（宁可显示 0，也不能让面板炸掉）
//   3. 写失败 → 不抛（记分挂了也不能拖垮切换）

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { countStatePath, readSwitchCount, writeSwitchCount } from '../lib/switch-count.mjs'

function makeRoot() {
  return mkdtempSync(join(tmpdir(), 'dcs-count-'))
}

function clean(root) {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* 临时目录删不掉不算测试失败 */
  }
}

test('countStatePath：落在 contexts 目录里，叫 .switch-count.json', () => {
  const dir = join(tmpdir(), 'some-contexts')
  assert.equal(countStatePath(dir), join(dir, '.switch-count.json'))
})

test('readSwitchCount：文件不存在 → 0', () => {
  const root = makeRoot()
  try {
    assert.equal(readSwitchCount(root), 0)
  } finally {
    clean(root)
  }
})

test('writeSwitchCount → readSwitchCount 能读回来', () => {
  const root = makeRoot()
  try {
    writeSwitchCount(root, 3)
    assert.equal(readSwitchCount(root), 3)
  } finally {
    clean(root)
  }
})

test('writeSwitchCount：写出的 JSON 形状是 {"count":N}', () => {
  const root = makeRoot()
  try {
    writeSwitchCount(root, 7)
    const raw = readFileSync(countStatePath(root), 'utf8')
    assert.deepEqual(JSON.parse(raw), { count: 7 })
  } finally {
    clean(root)
  }
})

test('writeSwitchCount：覆盖旧值，不是追加', () => {
  const root = makeRoot()
  try {
    writeSwitchCount(root, 2)
    writeSwitchCount(root, 5)
    assert.equal(readSwitchCount(root), 5)
  } finally {
    clean(root)
  }
})

test('readSwitchCount：JSON 坏掉 → 0，不抛', () => {
  const root = makeRoot()
  try {
    writeFileSync(countStatePath(root), '{这不是 json', 'utf8')
    assert.equal(readSwitchCount(root), 0)
  } finally {
    clean(root)
  }
})

test('readSwitchCount：count 字段是字符串也能转', () => {
  const root = makeRoot()
  try {
    writeFileSync(countStatePath(root), JSON.stringify({ count: '12' }), 'utf8')
    assert.equal(readSwitchCount(root), 12)
  } finally {
    clean(root)
  }
})

test('readSwitchCount：缺 count 字段 → 0', () => {
  const root = makeRoot()
  try {
    writeFileSync(countStatePath(root), JSON.stringify({ other: 1 }), 'utf8')
    assert.equal(readSwitchCount(root), 0)
  } finally {
    clean(root)
  }
})

test('writeSwitchCount：目录不存在时不抛，也不留下垃圾文件', () => {
  const root = makeRoot()
  try {
    const missing = join(root, 'no-such-dir')
    assert.doesNotThrow(() => writeSwitchCount(missing, 1))
    assert.equal(existsSync(countStatePath(missing)), false)
  } finally {
    clean(root)
  }
})
