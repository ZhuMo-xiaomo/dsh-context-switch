/**
 * 独立 DSH_HOME 的回归测试。
 *
 * 原实现把 sessions 根写死成 `homedir()/.dsh`，于是「独立 home」的镜像
 * 会去读真实 ~/.dsh 的历史（跨 home 读数据）。这里锁三条：
 *   1. 不传 dshHome 时认 $DSH_HOME
 *   2. 配置里显式 dshHome 优先于环境变量
 *   3. 两者都没有才退回 ~/.dsh
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { readLastSessionTail, cwdToSessionDirName } from '../lib/now-card.mjs'
import { resolveConfig } from '../lib/index.js'

function makeHomeWithSession(cwd, texts) {
  const home = mkdtempSync(join(tmpdir(), 'dcs-home-'))
  const dir = join(home, 'sessions', cwdToSessionDirName(cwd), 'session-a')
  mkdirSync(dir, { recursive: true })
  const events = texts.map((t, i) => ({ type: i % 2 ? 'assistant' : 'user', data: { text: t }, seq: i }))
  writeFileSync(
    join(dir, 'session.v4.jsonl.zstd'),
    Buffer.concat(events.map((e) => zstdCompressSync(Buffer.from(JSON.stringify(e) + '\n', 'utf8')))),
  )
  return home
}

test('readLastSessionTail：不传 dshHome 时认 $DSH_HOME', () => {
  // 端口无关的假工作区路径（测试要能跨平台跑）
  const cwd = join(tmpdir(), 'dcs-workspace')
  const home = makeHomeWithSession(cwd, ['上一句', '上一答'])
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const r = readLastSessionTail({ cwd, activeWindowMs: 0 })
    assert.equal(r.error, null)
    assert.equal(r.messages.length, 2)
    assert.equal(r.messages[0].text, '上一句')
    assert.equal(r.messages[1].role, 'assistant')
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    rmSync(home, { recursive: true, force: true })
  }
})

test('resolveConfig：dshHome 显式值优先，支持 ~ 展开', () => {
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = 'C:\\somewhere-else'
  try {
    assert.equal(resolveConfig({ dshHome: '~/my-home' }).dshHome, join(homedir(), 'my-home'))
    assert.equal(resolveConfig({}).dshHome, 'C:\\somewhere-else')
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
  }
})

test('resolveConfig：没有 dshHome 也没有 DSH_HOME → 空串（由 now-card 退回 ~/.dsh）', () => {
  const old = process.env.DSH_HOME
  delete process.env.DSH_HOME
  try {
    assert.equal(resolveConfig({}).dshHome, '')
  } finally {
    if (old !== undefined) process.env.DSH_HOME = old
  }
})
