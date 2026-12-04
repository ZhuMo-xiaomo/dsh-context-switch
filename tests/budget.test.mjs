// budget.test.mjs —— 面板上当场调「四层合计预算」。
//
// 两块契约：
//   A. clampMaxChars：面板输入 → 合法预算（非数字不炸、超范围钳住、没给值回退）
//   B. persistConfigValue：写回 cordis.patch.yml
//      （节不存在 → 新建 / 键已存在 → 覆盖 / 键不存在 → 插进 config 块，且都留备份）

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clampMaxChars, persistConfigValue, resolveConfig, MIN_MAX_CHARS, MAX_MAX_CHARS } from '../lib/index.js'

// ── A. 钳制 ──────────────────────────────────────────────────

test('clampMaxChars：正常值原样通过', () => {
  assert.equal(clampMaxChars(6000, 1234), 6000)
  assert.equal(clampMaxChars('8000', 1234), 8000)
})

test('clampMaxChars：低于下限 → 钳到 256', () => {
  assert.equal(clampMaxChars(1, 6000), MIN_MAX_CHARS)
  assert.equal(clampMaxChars(-999, 6000), MIN_MAX_CHARS)
  assert.equal(clampMaxChars(0, 6000), MIN_MAX_CHARS)
})

test('clampMaxChars：高于上限 → 钳到 20000（防手滑撑爆 prompt）', () => {
  assert.equal(clampMaxChars(999999, 6000), MAX_MAX_CHARS)
  assert.equal(clampMaxChars(1e12, 6000), MAX_MAX_CHARS)
})

test('clampMaxChars：没给值 → 回退到当前值，不是钳成 256', () => {
  // `Number(null)` 是 0，不特判的话「没填」会变成「填了 256」——这条就是钉这个
  assert.equal(clampMaxChars(undefined, 6000), 6000)
  assert.equal(clampMaxChars(null, 6000), 6000)
  assert.equal(clampMaxChars('', 6000), 6000)
})

test('clampMaxChars：非数字 → 回退，不抛错', () => {
  assert.equal(clampMaxChars('abc', 6000), 6000)
  assert.equal(clampMaxChars(NaN, 6000), 6000)
  // Infinity 不是「很大的数」，是非法输入 → 回退（不是钳到上限）
  assert.equal(clampMaxChars(Infinity, 6000), 6000)
})

test('clampMaxChars：小数四舍五入', () => {
  assert.equal(clampMaxChars(6000.4, 1), 6000)
  assert.equal(clampMaxChars(6000.6, 1), 6001)
})

// ── B. 写回配置 ──────────────────────────────────────────────

/** 造一个临时 patch 文件，返回路径 */
function tmpPatch(content) {
  const dir = mkdtempSync(join(tmpdir(), 'dcs-budget-'))
  const p = join(dir, 'cordis.patch.yml')
  writeFileSync(p, content, 'utf8')
  return p
}

test('persistConfigValue：整节不存在 → 新建一节', () => {
  const p = tmpPatch('# 空 patch\n')
  const r = persistConfigValue(p, 'maxChars', 9000)
  assert.equal(r.added, true)
  const out = readFileSync(p, 'utf8')
  assert.match(out, /- id: dsh-context-switch/)
  assert.match(out, /maxChars: 9000/)
  assert.ok(existsSync(r.backup), '应该有备份文件')
})

test('persistConfigValue：键已存在 → 原地覆盖，不重复', () => {
  const p = tmpPatch(
    [
      '- id: dsh-context-switch',
      '  name: dsh-context-switch',
      '  config:',
      '    active: night',
      '    maxChars: 6000',
      '    order: -300',
      '',
    ].join('\n'),
  )
  const r = persistConfigValue(p, 'maxChars', 8000)
  assert.equal(r.updated, true)
  const out = readFileSync(p, 'utf8')
  assert.match(out, /maxChars: 8000/)
  assert.doesNotMatch(out, /maxChars: 6000/)
  assert.equal((out.match(/maxChars:/g) || []).length, 1, '不能写出两行 maxChars')
  // 邻居不能被动到
  assert.match(out, /active: night/)
  assert.match(out, /order: -300/)
})

test('persistConfigValue：键不存在 → 插进 config 块里，不跑到文件尾巴', () => {
  const p = tmpPatch(
    [
      '- id: dsh-context-switch',
      '  name: dsh-context-switch',
      '  config:',
      '    active: night',
      '',
      '- id: 下一个插件',
      '  config:',
      '    foo: bar',
      '',
    ].join('\n'),
  )
  const r = persistConfigValue(p, 'maxChars', 7000)
  assert.equal(r.updated, false)
  const lines = readFileSync(p, 'utf8').split(/\r?\n/)
  const keyLine = lines.findIndex((l) => /maxChars:/.test(l))
  const nextSection = lines.findIndex((l) => /^- id: 下一个插件/.test(l))
  assert.ok(keyLine > 0, '应该写进去了')
  assert.ok(keyLine < nextSection, '必须落在下一节之前，不能串到别人家里')
  assert.match(lines[keyLine], /^ {4}maxChars: 7000$/, '缩进要和 config 块其他键对齐')
})

test('persistConfigValue：非法键名 → 抛错（防注入进去写出奇怪的 YAML）', () => {
  const p = tmpPatch('- id: dsh-context-switch\n')
  assert.throws(() => persistConfigValue(p, 'max Chars: 1\n  hacked', 1), /非法的配置键/)
})

test('persistConfigValue：每次写都刷新备份', () => {
  const p = tmpPatch('- id: dsh-context-switch\n  config:\n    maxChars: 6000\n')
  const r1 = persistConfigValue(p, 'maxChars', 7000)
  assert.ok(existsSync(r1.backup))
  assert.match(readFileSync(r1.backup, 'utf8'), /maxChars: 6000/, '备份存的是改之前的内容')
  persistConfigValue(p, 'maxChars', 8000)
  assert.match(readFileSync(r1.backup, 'utf8'), /maxChars: 7000/, '第二次写时备份换成 7000')
})

// ── C. resolveConfig：配置文件这条路也得钳 ────────────────────
//
// 2026-12-02 审计补的：README 写「范围 256–20000」，但 clampMaxChars() 只被
// `/api/budget` 调用。直接写进 cordis.patch.yml 的 maxChars 走的是 resolveConfig()，
// 那里原来只有 `Math.max(256, …)` 一道下限 —— 填 999999 会被照单全收，
// prompt 撑爆、模型直接报超长。这三条钉住「配置层和面板层守同一道线」。

test('resolveConfig：maxChars 超上限 → 钳到 20000（配置层也守）', () => {
  assert.equal(resolveConfig({ maxChars: 999999 }).maxChars, MAX_MAX_CHARS)
  assert.equal(resolveConfig({ maxChars: 1e12 }).maxChars, MAX_MAX_CHARS)
  assert.equal(resolveConfig({ maxChars: '100000' }).maxChars, MAX_MAX_CHARS)
})

test('resolveConfig：maxChars 低于下限 → 钳到 256', () => {
  assert.equal(resolveConfig({ maxChars: 1 }).maxChars, MIN_MAX_CHARS)
  assert.equal(resolveConfig({ maxChars: -5 }).maxChars, MIN_MAX_CHARS)
})

test('resolveConfig：maxChars 在区间内 → 原样（含两个边界）', () => {
  assert.equal(resolveConfig({ maxChars: 6000 }).maxChars, 6000)
  assert.equal(resolveConfig({}).maxChars, 6000, '不填就是默认 6000')
  assert.equal(resolveConfig({ maxChars: MIN_MAX_CHARS }).maxChars, MIN_MAX_CHARS)
  assert.equal(resolveConfig({ maxChars: MAX_MAX_CHARS }).maxChars, MAX_MAX_CHARS)
})
