/**
 * DSH 0.4 兼容层的单元测试：自动压缩线的两版公式与配置形状判别。
 *
 * 0.2：`floor(min(W×thresholdRatio, W−O−headroomTokens))`，默认 0.8 / 65,536；
 * 0.4：`floor(min(W×thresholdRatio, W−headroomTokens))`，默认 0.9 / 32,768（不扣输出预留）。
 * 拿不到 compaction 配置时按 0.2 默认值兜底，保持老 profile 行为不变。
 *
 * 运行：node tests/compat.test.mjs
 */
import assert from 'node:assert/strict'
import {
  autoPolicyOf, autoThreshold, isModernCompactionConfig, thresholds, thresholdsForTier,
} from '../lib/bands.js'

let checks = 0
const check = (name, fn) => { fn(); checks += 1; console.log(`ok ${checks} - ${name}`) }

const V4 = {
  thresholdRatio: 0.9,
  headroomTokens: 32768,
  retainTail: false,
  quoteRatio: 0.16,
  quoteTokens: 32768,
  minSummaryTokens: 16384,
  modelPolicies: [],
  auto: true,
}
const V2 = { thresholdRatio: 0.8, headroomTokens: 65536, retainRatio: 0.16, auto: true, modelPolicies: [] }

check('配置形状判别', () => {
  assert.equal(isModernCompactionConfig(V4), true)
  assert.equal(isModernCompactionConfig(V2), false)
  assert.equal(isModernCompactionConfig(undefined), false)
})

check('0.4：1M 窗口的自动线是 900,000，观察/报警线不变', () => {
  const policy = autoPolicyOf(V4, { provider: 'deepseek', model: 'deepseek-v4' })
  assert.equal(policy.modern, true)
  assert.equal(autoThreshold(1_000_000, 256_000, policy), 900_000)
  const t = thresholdsForTier(1_000_000, 256_000, 'high', {}, policy)
  assert.equal(t.watchAtTokens, 320_000)
  assert.equal(t.actAtTokens, 420_000)
  assert.equal(t.autoThresholdTokens, 900_000)
})

check('0.4：官方默认 DeepSeek 路由 1,048,576 → 943,718', () => {
  assert.equal(autoThreshold(1_048_576, 256_000, autoPolicyOf(V4)), 943_718)
})

check('0.2：1M 窗口仍是 678,464（与老行为一致）', () => {
  const policy = autoPolicyOf(V2)
  assert.equal(policy.modern, false)
  assert.equal(autoThreshold(1_000_000, 256_000, policy), 678_464)
  assert.equal(autoThreshold(1_000_000, 256_000), 678_464, '拿不到配置按 0.2 兜底')
})

check('128K 窗口下两版公式确实分叉（报警线被自动线钳制）', () => {
  const oldBands = thresholds(128_000, 0, {})
  const newBands = thresholds(128_000, 0, {}, autoPolicyOf(V4))
  assert.equal(oldBands.autoThresholdTokens, 62_464)
  assert.equal(newBands.autoThresholdTokens, 95_232)
  assert.ok(oldBands.actAtTokens <= oldBands.autoThresholdTokens)
  assert.ok(newBands.actAtTokens > oldBands.actAtTokens, '自动线抬高后，报警线不再被旧线压住')
})

check('modelPolicies 精确匹配路由；不匹配用顶层默认', () => {
  const config = {
    ...V4,
    modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 0.5, headroomTokens: 5000 }],
  }
  const hit = autoPolicyOf(config, { provider: 'p', model: 'm' })
  assert.equal(hit.thresholdRatio, 0.5)
  assert.equal(hit.headroomTokens, 5000)
  const miss = autoPolicyOf(config, { provider: 'p', model: 'other' })
  assert.equal(miss.thresholdRatio, 0.9)
  assert.equal(miss.headroomTokens, 32768)
})

check('auto=false：自动线为 0', () => {
  const policy = autoPolicyOf({ ...V4, auto: false })
  assert.equal(policy.autoEnabled, false)
  const t = thresholds(1_000_000, 0, {}, policy)
  assert.equal(t.autoThresholdTokens, 0)
  // 自动线为 0 时报警线不再被它钳制，仍由窗口比例/绝对上限决定
  assert.equal(t.actAtTokens, 420_000)
})

check('小窗口压力预算为负 → 0，不出现负数', () => {
  assert.equal(autoThreshold(32_768, 4_096, autoPolicyOf(V4)), 0)
  assert.equal(autoThreshold(0, 0, autoPolicyOf(V4)), 0)
})

console.log(`\n${checks} checks passed`)
