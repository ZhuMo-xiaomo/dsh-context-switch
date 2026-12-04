/**
 * 端点准入（CSRF 闸）的纯函数测试。
 *
 * 背景：插件的 exact 路由不经过 DSH /api 的 token 围栏，浏览器里任意网页
 * 都能对 127.0.0.1:<port> 发简单请求切上下文 / 改写 profile 配置。
 * 这里锁住「跨站必须被拒、同源必须放行、本机无 Origin 放行」三条。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { originAllowed, mutatingRequestOk } from '../lib/index.js'

const HOST = '127.0.0.1:61880'

test('无 Origin（本机进程 / curl）→ 放行', () => {
  assert.equal(originAllowed({ host: HOST }), true)
  assert.equal(originAllowed({}), true)
})

test('同源 Origin → 放行（大小写不敏感）', () => {
  assert.equal(originAllowed({ host: HOST, origin: `http://${HOST}` }), true)
  assert.equal(originAllowed({ host: 'LOCALHOST:3000', origin: 'http://localhost:3000' }), true)
  assert.equal(originAllowed({ host: '[::1]:3000', origin: 'http://[::1]:3000' }), true)
})

test('跨站 Origin → 拒绝', () => {
  assert.equal(originAllowed({ host: HOST, origin: 'https://evil.example' }), false)
  assert.equal(originAllowed({ host: HOST, origin: 'http://127.0.0.1:9999' }), false)
})

test('Origin: null（sandbox / file://）→ 拒绝', () => {
  assert.equal(originAllowed({ host: HOST, origin: 'null' }), false)
})

test('畸形 Origin / 缺 Host → 拒绝', () => {
  assert.equal(originAllowed({ host: HOST, origin: 'not a url' }), false)
  assert.equal(originAllowed({ origin: 'http://127.0.0.1:61880' }), false)
})

test('写操作：同源 + JSON → ok', () => {
  const r = mutatingRequestOk({ host: HOST, origin: `http://${HOST}`, 'content-type': 'application/json' })
  assert.equal(r.ok, true)
})

test('写操作：Content-Type 带 charset 也认', () => {
  const r = mutatingRequestOk({
    host: HOST,
    origin: `http://${HOST}`,
    'content-type': 'application/json; charset=utf-8',
  })
  assert.equal(r.ok, true)
})

test('写操作：text/plain 这类简单请求 → 415', () => {
  const r = mutatingRequestOk({ host: HOST, origin: `http://${HOST}`, 'content-type': 'text/plain' })
  assert.equal(r.ok, false)
  assert.equal(r.status, 415)
})

test('写操作：缺 Content-Type → 415（表单编码同理）', () => {
  assert.equal(mutatingRequestOk({ host: HOST }).status, 415)
  assert.equal(
    mutatingRequestOk({ host: HOST, 'content-type': 'application/x-www-form-urlencoded' }).status,
    415,
  )
})

test('写操作：跨站优先报 403，而不是 415', () => {
  const r = mutatingRequestOk({ host: HOST, origin: 'https://evil.example', 'content-type': 'application/json' })
  assert.equal(r.ok, false)
  assert.equal(r.status, 403)
})
