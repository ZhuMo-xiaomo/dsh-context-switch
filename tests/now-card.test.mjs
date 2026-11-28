// now-card.mjs —— 进度卡的解析。
//
// 两件事最容易出错：
//   1. 会话目录名怎么转（DSH 把 cwd 编码成 `--E-work--` 这种形状）
//   2. NOW.md 是人手写的，标题、勾选框、空节都得容错

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cwdToSessionDirName, parseNow, readNowCard } from '../lib/now-card.mjs'

function makeRoot() {
  return mkdtempSync(join(tmpdir(), 'dcs-nowcard-'))
}

function clean(root) {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* 临时目录删不掉不算测试失败 */
  }
}

// ── cwdToSessionDirName ───────────────────────────────────

test('cwdToSessionDirName：Windows 盘符路径', () => {
  assert.equal(cwdToSessionDirName('E:\\deepseek'), '--E-deepseek--')
})

test('cwdToSessionDirName：正斜杠也认', () => {
  assert.equal(cwdToSessionDirName('E:/work/proj'), '--E-work-proj--')
})

test('cwdToSessionDirName：空值返回 null', () => {
  assert.equal(cwdToSessionDirName(''), null)
  assert.equal(cwdToSessionDirName(null), null)
  assert.equal(cwdToSessionDirName(undefined), null)
})

// ── parseNow ──────────────────────────────────────────────

test('parseNow：四段都能解析', () => {
  const r = parseNow('## 正在做\n写测试\n\n## 未做完\n- [ ] A\n- [x] B')
  assert.equal(r.parsed, true)
  assert.deepEqual(r.doing, ['写测试'])
  assert.deepEqual(r.todo, ['A'])
  assert.deepEqual(r.done, ['B'])
})

test('parseNow：黑板单独一段', () => {
  const r = parseNow('## 黑板\n随便写点')
  assert.equal(r.parsed, true)
  assert.equal(r.board, '随便写点')
  assert.deepEqual(r.doing, [])
})

test('parseNow：勾上的进已做完，没勾的进未做完', () => {
  const r = parseNow('## 未做完\n- [ ] 没干\n- [x] 干完了')
  assert.deepEqual(r.todo, ['没干'])
  assert.deepEqual(r.done, ['干完了'])
})

test('parseNow：已做完段落里的 [x]', () => {
  const r = parseNow('## 已做完\n- [x] 甲\n- [x] 乙')
  assert.deepEqual(r.done, ['甲', '乙'])
})

test('parseNow：空内容 → parsed false', () => {
  const r = parseNow('')
  assert.equal(r.parsed, false)
  assert.deepEqual(r.doing, [])
  assert.deepEqual(r.todo, [])
  assert.deepEqual(r.done, [])
  assert.equal(r.board, '')
})

test('parseNow：空标题节不炸', () => {
  const r = parseNow('## 正在做')
  assert.equal(r.parsed, true)
  assert.deepEqual(r.doing, [])
})

test('parseNow：没有标题的正文兜底进「正在做」', () => {
  const r = parseNow('没有标题的正文')
  assert.deepEqual(r.doing, ['没有标题的正文'])
  assert.equal(r.parsed, false)
})

// ── readNowCard：真读文件 ─────────────────────────────────

test('readNowCard：读到自己那套的 NOW.md', () => {
  const root = makeRoot()
  try {
    const dir = join(root, 'demo')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'NOW.md'), '## 正在做\n做测试\n\n## 黑板\n随便写\n', 'utf8')

    const r = readNowCard(root, 'demo')
    assert.ok(r, '该读到内容')
    assert.deepEqual(r.doing, ['做测试'])
    assert.equal(r.board, '随便写')
    assert.ok(r.file.endsWith('NOW.md'))
  } finally {
    clean(root)
  }
})

test('readNowCard：上下文不存在 → null，不抛', () => {
  const root = makeRoot()
  try {
    assert.equal(readNowCard(root, 'nope'), null)
  } finally {
    clean(root)
  }
})

test('readNowCard：目录都不存在 → null，不抛', () => {
  assert.equal(readNowCard(join(tmpdir(), 'dcs-nowhere-' + Date.now()), 'x'), null)
})
