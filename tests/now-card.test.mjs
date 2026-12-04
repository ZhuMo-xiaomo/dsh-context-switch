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
import { zstdCompressSync } from 'node:zlib'
import { cwdToSessionDirName, parseNow, readNowCard, readLastSessionTail } from '../lib/now-card.mjs'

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

// ── readLastSessionTail：尾读多帧 zstd ────────────────────
//
// 会话文件 `session.v4.jsonl.zstd` 是**多帧追加写**的，读的时候只该读尾部
// 最后 maxBytes 字节（`readTailLines` 用 openSync + readSync 定位到 start），
// 再从第一个完整帧头开始解。
//
// 2026-12-02 修的那个洞：`readTailLines` 原来是 `readFileSync(file)` ——
// 不带范围参数 = **整个文件全读**，然后才 subarray 截尾。本模块头注释和 README
// 都写「只读尾部几十 KB」，代码却在 50 MB 的会话上照读不误。
//
// 下面三条钉的是**尾读行为正确**（读得到最后几条、maxBytes 边界不炸）。
// 真省内存靠 `readSync(fd, buf, 0, want, start)` 那一行——测试量不出来，靠评审看。

function frameOf(obj) {
  return zstdCompressSync(Buffer.from(JSON.stringify(obj) + '\n', 'utf8'))
}

function makeSession(dshHome, cwd, sid, events) {
  const dir = join(dshHome, 'sessions', cwdToSessionDirName(cwd), sid)
  mkdirSync(dir, { recursive: true })
  const f = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(f, Buffer.concat(events.map(frameOf)))
  return f
}

/** 造一条对话消息事件（`pickMessage` 认 type + data.role + data.text 这个形状） */
const msg = (role, text) => ({ type: role, data: { role, text } })

test('readLastSessionTail：多帧会话能读出全部消息', () => {
  const root = makeRoot()
  try {
    makeSession(root, 'E:/proj', 'sess-1', [
      msg('user', '第一条'),
      msg('assistant', '第二条'),
      msg('user', '第三条'),
    ])
    const r = readLastSessionTail({
      cwd: 'E:/proj',
      dshHome: root,
      limit: 10,
      activeWindowMs: 0, // 关掉「90 秒内动过就跳过」——测试文件是刚写的
    })
    assert.equal(r.error, null)
    assert.deepEqual(
      r.messages.map((m) => m.text),
      ['第一条', '第二条', '第三条'],
    )
  } finally {
    clean(root)
  }
})

test('readLastSessionTail：maxBytes 只够尾部时，前面的帧拿不到（证明从尾开始读）', () => {
  const root = makeRoot()
  try {
    // 200 帧，每帧几十字节；maxBytes 只给 300 → 装不下全部
    const events = []
    for (let i = 0; i < 200; i++) events.push(msg(i % 2 ? 'assistant' : 'user', `第 ${i} 条`))
    makeSession(root, 'E:/proj', 'sess-2', events)

    const r = readLastSessionTail({
      cwd: 'E:/proj',
      dshHome: root,
      limit: 1000,
      maxBytes: 300,
      activeWindowMs: 0,
    })
    assert.equal(r.error, null)
    assert.ok(r.messages.length > 0, '尾部总该读到几条')
    assert.ok(r.messages.length < 200, `只该读到尾部一小段，实际拿到 ${r.messages.length} 条`)
    // 最后一条一定在里面 —— 尾读的定义就是「最后那几条肯定读得到」
    assert.equal(r.messages[r.messages.length - 1].text, '第 199 条')
  } finally {
    clean(root)
  }
})

test('readLastSessionTail：maxBytes 小到装不下帧头 → 空结果，不抛', () => {
  const root = makeRoot()
  try {
    makeSession(root, 'E:/proj', 'sess-3', [msg('user', '你好')])
    const r = readLastSessionTail({
      cwd: 'E:/proj',
      dshHome: root,
      maxBytes: 1, // 连 zstd 魔数都装不下
      activeWindowMs: 0,
    })
    // 不炸是第一位的；结果空着也算对（调用方拿到 messages: [] 就什么都不显示）
    assert.deepEqual(r.messages, [])
    assert.ok(r.error === null || typeof r.error === 'string')
  } finally {
    clean(root)
  }
})
