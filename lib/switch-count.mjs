/**
 * switch-count.mjs —— 「换了几轮」的计数。
 *
 * 从 `index.js` 里搬出来的：原来这三个函数藏在 `apply` 的闭包里，
 * 想测只能把整个插件跑起来。单独成文件之后可以 import 直接测，
 * 行为一个字没变。
 *
 * 容错优先（跟 schedule.mjs 一个脾气）：
 *   - 文件不存在 → 0
 *   - JSON 坏了 → 0
 *   - 目录不可写 → 写失败也不抛，切换本身照常进行
 *
 * @module dsh-context-switch/switch-count
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 计数文件就放在 contexts 目录里，跟那几套上下文住一起 */
export function countStatePath(contextDir) {
  return join(String(contextDir ?? ''), '.switch-count.json')
}

/**
 * 读当前计数。
 * @param {string} contextDir
 * @returns {number} 读不到一律 0
 */
export function readSwitchCount(contextDir) {
  try {
    const p = countStatePath(contextDir)
    if (!existsSync(p)) return 0
    const j = JSON.parse(readFileSync(p, 'utf8'))
    return Number(j && j.count) || 0
  } catch {
    return 0
  }
}

/**
 * 写计数。写不进去就算了——不能让「记几分」这种事拖垮「切上下文」。
 * @param {string} contextDir
 * @param {number} n
 */
export function writeSwitchCount(contextDir, n) {
  try {
    writeFileSync(countStatePath(contextDir), JSON.stringify({ count: n }), 'utf8')
  } catch {
    /* 计数写不进去不影响切换本身 */
  }
}
