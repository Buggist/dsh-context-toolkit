/**
 * serviceOf() 的单元测试：作用域优先、全局兜底。
 *
 * 背景：桌面/Web profile 把 `compaction-basic` 从全局层禁用，改挂进 agent 预设的
 * 作用域（`dsh-web-app/cordis.patch.yml` 第 509-513 行 vs `presets/cordis.patch.yml`
 * 第 62-74 行）。所以插件只能 inject 全局的 `tools`，其余服务运行时从 `agent.ctx` 取。
 * 这段逻辑一旦退化，插件就会在桌面 profile 里静默 pending、工具永不出现。
 *
 * 运行：node tests/services.test.mjs
 */

import assert from 'node:assert/strict'
import { inject, routeOf, serviceOf } from '../lib/index.js'

let passed = 0

/** 极简断言包装。 */
function check(label, fn) {
  try {
    fn()
    passed += 1
    console.log(`ok   ${label}`)
  } catch (error) {
    console.log(`FAIL ${label}`)
    throw error
  }
}

/** 造一个只有 get() 的假上下文。 */
function fakeContext(services) {
  return { get: name => services[name] }
}

check('只 inject 全局存在的 tools，不再 inject compaction', () => {
  assert.deepEqual(inject, ['tools'])
  assert.ok(!inject.includes('compaction'))
})

check('优先用 agent 作用域里的服务（预设 realm）', () => {
  const globalCompaction = { where: 'global' }
  const scopedCompaction = { where: 'preset' }
  const ctx = fakeContext({ compaction: globalCompaction })
  const agent = { ctx: fakeContext({ compaction: scopedCompaction }) }
  assert.equal(serviceOf(ctx, agent, 'compaction'), scopedCompaction)
})

check('作用域里没有时退回全局上下文', () => {
  const globalCompaction = { where: 'global' }
  const ctx = fakeContext({ compaction: globalCompaction })
  const agent = { ctx: fakeContext({}) }
  assert.equal(serviceOf(ctx, agent, 'compaction'), globalCompaction)
})

check('agent 没有 scoped ctx 时直接走全局（headless 组合）', () => {
  const globalCompaction = { where: 'global' }
  const ctx = fakeContext({ compaction: globalCompaction })
  assert.equal(serviceOf(ctx, {}, 'compaction'), globalCompaction)
  assert.equal(serviceOf(ctx, undefined, 'compaction'), globalCompaction)
})

check('两边都没有时返回 undefined，由调用方报错', () => {
  const ctx = fakeContext({})
  assert.equal(serviceOf(ctx, { ctx: fakeContext({}) }, 'compaction'), undefined)
})

check('agent.ctx 的 get 抛错时不崩，退回全局', () => {
  const globalCompaction = { where: 'global' }
  const ctx = fakeContext({ compaction: globalCompaction })
  const agent = { ctx: { get: () => undefined } }
  assert.equal(serviceOf(ctx, agent, 'compaction'), globalCompaction)
})

check('0.2.2：model.current() 的路由优先于 options', () => {
  const agent = {
    options: { provider: 'p', model: 'deepseek-v4-pro' },
    model: { current: () => ({ provider: 'p', model: 'deepseek-flash' }) },
  }
  assert.deepEqual(routeOf(agent), { provider: 'p', model: 'deepseek-flash' })
})

check('0.2.0：没有 model 时读 options', () => {
  assert.deepEqual(routeOf({ options: { provider: 'p', model: 'deepseek-flash' } }), {
    provider: 'p', model: 'deepseek-flash',
  })
})

check('current() 无值或抛错时回退 options', () => {
  assert.deepEqual(routeOf({
    options: { provider: 'p', model: 'm' },
    model: { current: () => undefined },
  }), { provider: 'p', model: 'm' })
  assert.deepEqual(routeOf({
    options: { provider: 'p', model: 'm' },
    model: { current: () => { throw new Error('projection unavailable') } },
  }), { provider: 'p', model: 'm' })
})

console.log(`\n${passed} checks passed`)
