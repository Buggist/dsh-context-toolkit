/**
 * bands.js 的单元测试：不需要运行时，`node tests/bands.test.mjs` 直接跑。
 * 钉住的是「换个窗口也不能坏」那几条性质，以及 1M 窗口下的具体数字。
 */
import assert from 'node:assert/strict'
import {
  autoThreshold, bandOf, formatContextLine, quantizeHeadroom, quantizePercent, thresholds,
} from '../lib/bands.js'

let checks = 0
const check = (name, fn) => { fn(); checks += 1; console.log(`ok ${checks} - ${name}`) }

check('autoThreshold 复刻 compaction-basic 的 678,464', () => {
  assert.equal(autoThreshold(1_000_000, 256_000), 678_464)
})

check('窗口未知时 autoThreshold 为 0', () => {
  assert.equal(autoThreshold(0, 0), 0)
})

check('1M 窗口（预留 256K）：观察 320K / 报警 420K', () => {
  const t = thresholds(1_000_000, 256_000)
  assert.equal(t.watchAtTokens, 320_000)
  assert.equal(t.actAtTokens, 420_000)
  assert.equal(t.autoThresholdTokens, 678_464)
})

check('1M 窗口（无预留）：报警线仍是 420K，不被自动线抬高', () => {
  const t = thresholds(1_000_000, 0)
  assert.equal(t.watchAtTokens, 320_000)
  assert.equal(t.actAtTokens, 420_000)
  assert.ok(t.actAtTokens < t.autoThresholdTokens)
})

check('200K 窗口：按比例降到 64K / 84K，报警线不超过自动线的 85%', () => {
  const t = thresholds(200_000, 0)
  assert.equal(t.watchAtTokens, 64_000)
  assert.equal(t.actAtTokens, 84_000)
  assert.ok(t.actAtTokens <= t.autoThresholdTokens * 0.85)
})

check('128K 窗口：报警线被自动线钳住，仍严格小于自动线', () => {
  const t = thresholds(128_000, 0)
  assert.ok(t.actAtTokens > 0)
  assert.ok(t.actAtTokens < t.autoThresholdTokens)
  assert.ok(t.watchAtTokens < t.actAtTokens)
})

check('12K 小窗口：报警线按比例缩到 5,040，不顶到整个窗口', () => {
  const t = thresholds(12_000, 0)
  assert.equal(t.actAtTokens, 5_040)
  assert.equal(t.watchAtTokens, 3_840)
  assert.equal(t.autoThresholdTokens, 0)
})

check('任意窗口下都有 watch < act ≤ auto（或 auto 为 0）', () => {
  for (const window of [32_768, 65_536, 128_000, 200_000, 400_000, 1_000_000, 2_000_000]) {
    for (const reserved of [0, 4096, 65_536, 256_000]) {
      if (reserved >= window) continue
      const t = thresholds(window, reserved)
      assert.ok(t.watchAtTokens > 0, `watch>0 for ${window}/${reserved}`)
      assert.ok(t.watchAtTokens < t.actAtTokens, `watch<act for ${window}/${reserved}`)
      if (t.autoThresholdTokens > 0) {
        assert.ok(t.actAtTokens <= t.autoThresholdTokens || t.actAtTokens === t.watchAtTokens + 1,
          `act<=auto for ${window}/${reserved}`)
      }
    }
  }
})

check('段位边界是闭区间：等于观察线进 watch，等于报警线进 act', () => {
  const t = thresholds(1_000_000, 256_000)
  assert.equal(bandOf(t.watchAtTokens - 1, t), 'healthy')
  assert.equal(bandOf(t.watchAtTokens, t), 'watch')
  assert.equal(bandOf(t.actAtTokens - 1, t), 'watch')
  assert.equal(bandOf(t.actAtTokens, t), 'act')
})

check('百分比量化到 5% 台阶', () => {
  assert.equal(quantizePercent(37.9), 35)
  assert.equal(quantizePercent(40), 40)
  assert.equal(quantizePercent(0.4), 0)
})

check('剩余空间量化到 25K 台阶（四舍五入）', () => {
  assert.equal(quantizeHeadroom(92_300), 100_000)
  assert.equal(quantizeHeadroom(12_000), 0)
  assert.equal(quantizeHeadroom(400_000), 400_000)
})

check('注入行三段文案不同：healthy 只报数，watch/act 点名 compact_context 且要求先压后答', () => {
  const healthy = formatContextLine({ band: 'healthy', surfaceTokens: 280_000, window: 1_000_000, headroomToAct: 140_000 })
  const watch = formatContextLine({ band: 'watch', surfaceTokens: 380_000, window: 1_000_000, headroomToAct: 40_000 })
  const act = formatContextLine({ band: 'act', surfaceTokens: 470_000, window: 1_000_000, headroomToAct: 0 })
  assert.match(healthy, /ctx ~25%/)
  assert.ok(!/archive|compact/.test(healthy), healthy)
  assert.match(watch, /watch: /)
  assert.match(watch, /闭环点/, '观察带要点名"闭环点"')
  assert.match(watch, /compact_context/, '观察带要点名工具')
  assert.match(watch, /用户新输入若不属于当前任务/, '观察带要写明换新任务就是闭环点')
  assert.match(watch, /用户新需求/, '要把用户新需求记进 memory')
  assert.ok(watch.indexOf('compact_context') < watch.indexOf('再处理新输入'), '要先压缩、后处理新输入')
  assert.match(watch, /若返回 queued，就结束本轮等唤醒/, '区分立即压与 queued（桌面/Web）两种路径')
  assert.match(watch, /别等用户提醒/)
  assert.match(act, /past act-line/)
  assert.match(act, /act: /)
  assert.match(act, /compact_context/, '报警带要点名工具')
  assert.match(act, /用户输入不高于压缩优先级/, '报警带要写明用户输入不高于压缩优先级')
  assert.match(act, /不得先答用户或等下一轮/, '报警带禁止先答用户再拖到下一轮')
  assert.match(act, /用户明确说先别压除外/, '用户明确指示例外')
  assert.match(act, /queued 就结束本轮等唤醒/)
})

check('同样的数字产生完全相同的文本（离散化后不重复下发）', () => {
  const a = formatContextLine({ band: 'watch', surfaceTokens: 371_000, window: 1_000_000, headroomToAct: 70_100 })
  const b = formatContextLine({ band: 'watch', surfaceTokens: 374_000, window: 1_000_000, headroomToAct: 76_500 })
  assert.equal(a, b)
})

console.log(`\n${checks} checks passed`)
