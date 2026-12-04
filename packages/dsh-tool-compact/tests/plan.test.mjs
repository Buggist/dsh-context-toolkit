/**
 * plan.js 的单元测试：用合成事件验证选段/平衡/保留量，不依赖运行时。
 *
 * 选段算法是 DSH `compaction-basic/src/region.ts:117-155` 的逐行移植，
 * 所以这里重点钉住四个易错点：system 头不进阴影、未回答的 tool-call 不能切断、
 * keepTokens=0 只留最后一个平衡 step、保留量覆盖全表时返回 null。
 *
 * 运行：node tests/plan.test.mjs
 */

import assert from 'node:assert/strict'
import { autoThreshold, balanceCuts, resolveKeepTokens, selectRange, sumTokens } from '../lib/plan.js'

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

/** 构造一条事件。 */
function ev(seq, type, data = {}) {
  return { seq, type, time: 1000 + seq, data }
}

/** assistant 消息，带 n 个 tool-call。 */
function assistant(seq, calls) {
  const content = []
  for (let i = 0; i < calls; i += 1) content.push({ type: 'tool-call', id: `call-${seq}-${i}` })
  if (calls === 0) content.push({ type: 'text', text: `assistant ${seq}` })
  return ev(seq, 'assistant/message', { message: { role: 'assistant', content } })
}

/** 会话替身：只需 surface.nodes + eventAt。 */
function sessionOf(events) {
  const bySeq = new Map(events.map(event => [event.seq, event]))
  return {
    id: 'test-session',
    surface: { nodes: events.map(event => event.seq), replaceGeneration: 0 },
    eventAt: seq => bySeq.get(seq),
  }
}

/** 测量替身：每个节点按给定价格计价。 */
function measurementOf(session, prices) {
  const nodes = session.surface.nodes.map((seq, index) => ({
    seq,
    tokens: prices[index],
    heuristicTokens: prices[index],
  }))
  return { totalTokens: sumTokens(nodes), nodes }
}

// 一段典型历史：system + 4 个完整 step（每个 step = assistant(tool-call) + tool/result）
const log = [
  ev(0, 'system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }),
  ev(1, 'user/message', { message: { role: 'user', content: [{ type: 'text', text: 'task' }] } }),
  assistant(2, 1), ev(3, 'tool/result'),
  ev(4, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] } }),
  ev(5, 'user/message', { message: { role: 'user', content: [{ type: 'text', text: 'b' }] } }),
  assistant(6, 1), ev(7, 'tool/result'),
]
const session = sessionOf(log)
// 每节点 100 tokens 的均匀价
const prices = log.map(() => 100)
const measurement = measurementOf(session, prices)

check('balanceCuts 在完整 step 之间为 true，在 step 中间为 false', () => {
  const cuts = balanceCuts(session, session.surface.nodes)
  assert.equal(cuts.length, log.length + 1)
  assert.equal(cuts[0], true)
  assert.equal(cuts[3], false, 'seq 3 之前的切点仍在未回答的 tool-call 内')
  assert.equal(cuts[4], true, 'seq 4 之前是一个完整 step 的边界')
  assert.equal(cuts[7], false, 'seq 7 之前 tool-call 仍未回答')
  assert.equal(cuts[8], true)
})

check('keepTokens=0 只保留最后一个平衡 step 的尾部', () => {
  const plan = selectRange(session, measurement, 0)
  assert.ok(plan !== null)
  // 从尾往前：keepFromIdx 落到 7，且 cuts[7]=false（seq 6 的 tool-call 还开着）
  // → 回退到 6，cuts[6]=true → 停。阴影到 seq 5 为止，只留 seq 6+7 这一组。
  assert.equal(plan.start, 1, 'system 之后的第一个节点')
  assert.equal(plan.end, 5, '最后一个完整边界之前的节点')
  assert.equal(plan.shadowedNodes, 5)
  assert.equal(plan.keptNodes, 2)
  assert.equal(plan.keptTokens, 200)
})

check('保留尾巴按价格从尾累加', () => {
  const plan = selectRange(session, measurement, 250)
  assert.ok(plan !== null)
  // 累加 7(100) → 6(200) → 5(300 ≥ 250) → keepFromIdx=5；cuts[5]=true
  assert.equal(plan.start, 1)
  assert.equal(plan.end, 4)
  assert.equal(plan.shadowedNodes, 4)
  assert.equal(plan.keptNodes, 3)
  assert.equal(plan.keptTokens, 300)
})

check('system 头永不进阴影', () => {
  const plan = selectRange(session, measurement, 0)
  assert.ok(plan !== null)
  assert.notEqual(plan.start, 0)
  assert.ok(!plan.shadowedSeqs.includes(0))
})

check('保留量覆盖整表时返回 null（无事可做）', () => {
  assert.equal(selectRange(session, measurement, 999999), null)
  assert.equal(selectRange(session, measurement, measurement.totalTokens), null)
})

check('尾部有未回答的 tool-call 时切点回退，不拆开 step', () => {
  const openLog = [
    ev(0, 'system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }),
    ev(1, 'user/message', { message: { role: 'user', content: [{ type: 'text', text: 'a' }] } }),
    ev(2, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'b' }] } }),
    ev(3, 'user/message', { message: { role: 'user', content: [{ type: 'text', text: 'c' }] } }),
    assistant(4, 2), // 当前 step：两个 tool-call 还没结果
  ]
  const openSession = sessionOf(openLog)
  const openMeasurement = measurementOf(openSession, openLog.map(() => 100))
  const plan = selectRange(openSession, openMeasurement, 0)
  assert.ok(plan !== null)
  // cuts[4]=true 表示 seq 4 之前的切点是干净的；keepFromIdx=4 无需回退 → 阴影到 seq 3
  assert.equal(plan.end, 3)
  assert.ok(!plan.shadowedSeqs.includes(4), '未闭合的 step 不能被折进摘要')
})

check('surface 与计价表不一致时报错而不是瞎选', () => {
  const broken = { ...measurement, nodes: measurement.nodes.slice(0, 3) }
  assert.throws(() => selectRange(session, broken, 0), /does not match the session surface/)
})

check('损坏的 surface（tool/result 无对应调用）被拒绝', () => {
  const corrupt = sessionOf([ev(0, 'tool/result')])
  assert.throws(() => balanceCuts(corrupt, [0]), /no unanswered tool-call/)
})

check('resolveKeepTokens：显式值优先且夹到非负', () => {
  const config = { keepRatio: 0.15, minKeepTokens: 8192 }
  assert.equal(resolveKeepTokens(0, 1_000_000, 500_000, config), 0)
  assert.equal(resolveKeepTokens(12_345, 1_000_000, 500_000, config), 12_345)
  assert.equal(resolveKeepTokens(-5, 1_000_000, 500_000, config), 0)
})

check('resolveKeepTokens：默认按窗口比例，受下限与半窗上限约束', () => {
  const config = { keepRatio: 0.15, minKeepTokens: 8192 }
  assert.equal(resolveKeepTokens(undefined, 1_000_000, 800_000, config), 150_000)
  assert.equal(resolveKeepTokens(undefined, 32_768, 20_000, config), 8192, '小窗口落到 minKeepTokens')
  assert.equal(resolveKeepTokens(undefined, 0, 10_000, config), 2000, '窗口未知按占用 20%')
})

check('autoThreshold 复刻 compaction-basic 的默认公式', () => {
  // W=1,000,000 / O=256,000 / headroom=65,536 → min(800,000, 678,464) = 678,464
  assert.equal(autoThreshold(1_000_000, 256_000), 678_464)
  // 小窗口下压力预算为负 → 触发线归零（对应 C3 那个静默禁用的陷阱）
  assert.equal(autoThreshold(32_768, 4_096), 0)
  assert.equal(autoThreshold(0, 0), 0)
})

console.log(`\n${passed} checks passed`)
