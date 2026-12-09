/**
 * 档位（high / medium / low）的单元测试：`node tests/tiers.test.mjs` 直接跑。
 *
 * 钉住的三件事：
 *   1. 认得出的模型落到对的档位，认不出的落到保守档（medium），而不是乐观档；
 *   2. 档位只影响比例与绝对上限，不影响「watch < act ≤ 自动线 85%」这些硬性质；
 *   3. 1M 窗口下 high 档必须仍然精确等于实测校准过的 320K / 420K——换了模型不能把老模型改坏。
 */
import assert from 'node:assert/strict'
import {
  DEFAULT_TIER, TIER_IDS, TIERS, thresholdsForTier, tierEntryFor, tierFor,
} from '../lib/bands.js'
import { resolveTier, tierNote } from '../lib/index.js'

let checks = 0
const check = (name, fn) => { fn(); checks += 1; console.log(`ok ${checks} - ${name}`) }

check('1M 窗口：high 档就是实测校准的 320K / 420K（老模型行为不变）', () => {
  const t = thresholdsForTier(1_000_000, 256_000, 'high')
  assert.equal(t.watchAtTokens, 320_000)
  assert.equal(t.actAtTokens, 420_000)
  assert.equal(t.autoThresholdTokens, 678_464)
})

check('1M 窗口：medium 档压到 250K / 330K', () => {
  const t = thresholdsForTier(1_000_000, 256_000, 'medium')
  assert.equal(t.watchAtTokens, 250_000)
  assert.equal(t.actAtTokens, 330_000)
})

check('1M 窗口：low 档压到 150K / 200K（腐烂点 ~184K 的模型）', () => {
  const t = thresholdsForTier(1_000_000, 256_000, 'low')
  assert.equal(t.watchAtTokens, 150_000)
  assert.equal(t.actAtTokens, 200_000)
})

check('小窗口仍按比例缩：200K 窗口 medium → 50K / 66K', () => {
  const t = thresholdsForTier(200_000, 0, 'medium')
  assert.equal(t.watchAtTokens, 50_000)
  assert.equal(t.actAtTokens, 66_000)
})

check('三个档位的腐烂点单调递减', () => {
  assert.ok(TIERS.high.rotPointTokens > TIERS.medium.rotPointTokens)
  assert.ok(TIERS.medium.rotPointTokens > TIERS.low.rotPointTokens)
})

check('档位名集合固定，默认档是 medium（保守）', () => {
  assert.deepEqual([...TIER_IDS].sort(), ['high', 'low', 'medium'])
  assert.equal(DEFAULT_TIER, 'medium')
})

check('认得出的模型落到对的档位', () => {
  assert.equal(tierFor('deepseek-v4.1-flash'), 'high')
  assert.equal(tierFor('deepseek-flash'), 'high')
  assert.equal(tierFor('DeepSeek-V4.1-Flash'), 'high', '大小写不敏感')
  assert.equal(tierFor('glm-5.2'), 'high')
  assert.equal(tierFor('kimi-k3'), 'high')
  assert.equal(tierFor('deepseek-v4-pro'), 'medium')
  assert.equal(tierFor('claude-opus-4.6'), 'medium')
  assert.equal(tierFor('gpt-5.5'), 'medium')
  assert.equal(tierFor('qwen3.7-max'), 'low')
  assert.equal(tierFor('mimo-v2.5-pro'), 'low')
})

check('认不出的模型落到 medium，并明确 matched 为空', () => {
  const entry = tierEntryFor('some-unknown-model-9000')
  assert.equal(entry.tier, 'medium')
  assert.equal(entry.matched, null)
  assert.equal(tierFor(''), 'medium')
  assert.equal(tierFor(undefined), 'medium')
})

check('resolveTier：配置写死时优先，且标 source=config', () => {
  const agent = { options: { provider: 'deepseek-official', model: 'deepseek-flash' } }
  const view = resolveTier(agent, { tier: 'low' })
  assert.equal(view.tier, 'low')
  assert.equal(view.source, 'config')
})

check('resolveTier：没写死时按模型识别，标 source=model', () => {
  const agent = { options: { provider: 'deepseek-official', model: 'deepseek-flash' } }
  const view = resolveTier(agent, { tier: '' })
  assert.equal(view.tier, 'high')
  assert.equal(view.source, 'model')
  assert.equal(view.matched, 'deepseek-flash')
})

check('resolveTier：未知模型标 source=default（降级可诊断）', () => {
  const view = resolveTier({ options: { model: 'mystery' } }, { tier: '' })
  assert.equal(view.tier, 'medium')
  assert.equal(view.source, 'default')
})

check('tierNote 说清档位、来源、比例，并给出改法', () => {
  const note = tierNote({ tier: 'medium', source: 'default', model: 'mystery', provider: 'p', matched: null })
  assert.ok(note.includes('档位 medium'), note)
  assert.ok(note.includes('未收录'), '未知模型要说明为什么走这一档')
  assert.ok(note.includes('0.25 / 0.33'), '要给出实际比例')
  assert.ok(note.includes('tier: high|medium|low'), '要告诉用户怎么改')
  const byModel = tierNote({ tier: 'high', source: 'model', model: 'deepseek-flash', provider: 'p', matched: 'deepseek-flash' })
  assert.ok(byModel.includes('按模型 deepseek-flash 识别'), byModel)
  const byConfig = tierNote({ tier: 'low', source: 'config', model: '', provider: '', matched: null })
  assert.ok(byConfig.includes('插件配置指定'), byConfig)
})

check('任意档位 × 任意窗口：watch > 0、watch < act、act ≤ 自动线（或有自动线时）', () => {
  for (const tier of TIER_IDS) {
    for (const window of [32_768, 128_000, 200_000, 400_000, 1_000_000, 2_000_000]) {
      for (const reserved of [0, 4096, 65_536, 256_000]) {
        if (reserved >= window) continue
        const t = thresholdsForTier(window, reserved, tier)
        const label = `${tier}/${window}/${reserved}`
        assert.ok(t.watchAtTokens > 0, `watch>0 ${label}`)
        assert.ok(t.watchAtTokens < t.actAtTokens, `watch<act ${label}`)
        if (t.autoThresholdTokens > 0) {
          assert.ok(t.actAtTokens <= t.autoThresholdTokens, `act<=auto ${label}`)
        }
      }
    }
  }
})

check('显式覆盖仍然盖得住档位（绝对上限优先）', () => {
  const t = thresholdsForTier(1_000_000, 0, 'high', { absoluteAct: 300_000 })
  assert.equal(t.actAtTokens, 300_000)
  assert.ok(t.watchAtTokens <= t.actAtTokens)
})

check('不认识的档位名退回默认档，不抛错', () => {
  const t = thresholdsForTier(1_000_000, 256_000, 'ludicrous')
  const d = thresholdsForTier(1_000_000, 256_000, DEFAULT_TIER)
  assert.deepEqual(t, d)
})

check('0.2.2：agent.model.current() 优先于 options（会话中途换模型）', () => {
  const agent = {
    options: { provider: 'p', model: 'deepseek-v4-pro' },
    model: { current: () => ({ provider: 'p', model: 'deepseek-flash' }) },
  }
  const view = resolveTier(agent, { tier: '' })
  assert.equal(view.model, 'deepseek-flash')
  assert.equal(view.tier, 'high')
})

check('0.2.0：没有 agent.model 时回退 options', () => {
  const agent = { options: { provider: 'p', model: 'deepseek-flash' } }
  const view = resolveTier(agent, { tier: '' })
  assert.equal(view.model, 'deepseek-flash')
  assert.equal(view.tier, 'high')
})

check('current() 无选择或抛错时回退 options', () => {
  const empty = { options: { provider: 'p', model: 'deepseek-flash' }, model: { current: () => undefined } }
  assert.equal(resolveTier(empty, { tier: '' }).tier, 'high')
  const broken = {
    options: { provider: 'p', model: 'deepseek-flash' },
    model: { current: () => { throw new Error('projection unavailable') } },
  }
  assert.equal(resolveTier(broken, { tier: '' }).tier, 'high')
})

console.log(`\n${checks} checks passed`)
