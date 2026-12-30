/**
 * DSH 0.4 兼容层的单元测试：根作用域解析 + 自动压缩线（两版公式）。
 *
 * 0.4 的两个行为变化（源码核对 + 官方升级指南）：
 *   · Cordis 4.0.0-rc.12（DSH 0.2.2-rc.2）起 `ctx.root` 被移除，0.4 上读它会抛错；
 *     根上下文要从 `ctx[Symbol.for('cordis.root')]` 取。
 *   · compaction-basic 的自动触发线：0.2 是 min(W×0.8, W−O−65536)，
 *     0.4 是 min(W×0.9, W−32768)，不再扣输出预留 O。
 *
 * 运行：node tests/compat.test.mjs
 */

import assert from 'node:assert/strict'
import { autoPolicyOf, autoThreshold, isModernCompactionConfig } from '../lib/plan.js'
import { rootOf } from '../lib/root.js'

let passed = 0

/** 极简断言包装：失败时打印用例名。 */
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

const ROOT = Symbol.for('cordis.root')

check('rootOf：0.2 老 Cordis 用 ctx.root', () => {
  const root = { tag: 'root' }
  assert.equal(rootOf({ root, on() {} }), root)
})

check('rootOf：0.4 只有 symbol，且读 ctx.root 会抛错', () => {
  const root = { tag: 'root' }
  const ctx = { on() {} }
  Object.defineProperty(ctx, ROOT, { value: root, enumerable: false })
  Object.defineProperty(ctx, 'root', {
    get() { throw new Error('cannot get property "root" without inject') },
  })
  assert.equal(rootOf(ctx), root, '不能去读 ctx.root，要从 symbol 拿')
})

check('rootOf：两者都有时优先 symbol（0.3 过渡期）', () => {
  const root = { tag: 'symbol-root' }
  const legacy = { tag: 'legacy-root' }
  const ctx = { root: legacy, on() {} }
  Object.defineProperty(ctx, ROOT, { value: root, enumerable: false })
  assert.equal(rootOf(ctx), root)
})

check('rootOf：都没有时退回 ctx 本身（不中断加载）', () => {
  const ctx = { on() {} }
  assert.equal(rootOf(ctx), ctx)
  assert.equal(rootOf(null), null)
})

const V4_CONFIG = {
  thresholdRatio: 0.9,
  headroomTokens: 32768,
  retainTail: false,
  quoteRatio: 0.16,
  quoteTokens: 32768,
  minSummaryTokens: 16384,
  modelPolicies: [],
  auto: true,
}

const V2_CONFIG = {
  thresholdRatio: 0.8,
  headroomTokens: 65536,
  retainRatio: 0.16,
  auto: true,
  modelPolicies: [],
}

check('配置形状判别：0.4 有 retainTail/quoteRatio，0.2 只有 retainRatio', () => {
  assert.equal(isModernCompactionConfig(V4_CONFIG), true)
  assert.equal(isModernCompactionConfig(V2_CONFIG), false)
  assert.equal(isModernCompactionConfig(undefined), false)
})

check('0.4 公式：1M 窗口不扣输出预留 → 900,000', () => {
  const policy = autoPolicyOf(V4_CONFIG, { provider: 'deepseek', model: 'deepseek-v4' })
  assert.deepEqual(policy, { modern: true, thresholdRatio: 0.9, headroomTokens: 32768, autoEnabled: true })
  assert.equal(autoThreshold(1_000_000, 256_000, policy), 900_000)
})

check('0.4 公式：官方默认 DeepSeek 路由 → 943,718', () => {
  // W=1,048,576：min(1,048,576×0.9=943,718.4, 1,048,576−32,768=1,015,808) → 943,718
  const policy = autoPolicyOf(V4_CONFIG)
  assert.equal(autoThreshold(1_048_576, 256_000, policy), 943_718)
})

check('0.2 公式：1M 窗口扣输出预留与 65536 → 678,464', () => {
  const policy = autoPolicyOf(V2_CONFIG)
  assert.equal(policy.modern, false)
  assert.equal(autoThreshold(1_000_000, 256_000, policy), 678_464)
})

check('modelPolicies 按 provider/model 精确覆盖阈值', () => {
  const config = {
    ...V4_CONFIG,
    modelPolicies: [
      { provider: 'p', model: 'm', thresholdRatio: 0.7, headroomTokens: 10_000 },
      { provider: 'p', model: 'other', thresholdRatio: 0.5 },
    ],
  }
  const hit = autoPolicyOf(config, { provider: 'p', model: 'm' })
  assert.equal(hit.thresholdRatio, 0.7)
  assert.equal(hit.headroomTokens, 10_000)
  assert.equal(autoThreshold(1_000_000, 0, hit), 700_000)
  const miss = autoPolicyOf(config, { provider: 'p', model: 'other' })
  assert.equal(miss.thresholdRatio, 0.5)
  assert.equal(miss.headroomTokens, 32768)
  // 不匹配任何覆盖项 → 用顶层默认
  const none = autoPolicyOf(config, { provider: 'q', model: 'x' })
  assert.equal(none.thresholdRatio, 0.9)
})

check('拿不到配置时按 0.2 默认兜底（保持老 profile 行为）', () => {
  assert.equal(autoPolicyOf(undefined), undefined)
  assert.equal(autoThreshold(1_000_000, 256_000), 678_464)
})

check('auto=false 时自动压缩线为 0（两版都不会自动触发）', () => {
  const policy = autoPolicyOf({ ...V4_CONFIG, auto: false })
  assert.equal(policy.autoEnabled, false)
  assert.equal(autoThreshold(1_000_000, 0, policy), 0)
})

check('小窗口压力预算为负时归零', () => {
  const policy4 = autoPolicyOf(V4_CONFIG)
  assert.equal(autoThreshold(32_768, 4_096, policy4), 0)
  assert.equal(autoThreshold(0, 0, policy4), 0)
})

console.log(`\n${passed} checks passed`)
