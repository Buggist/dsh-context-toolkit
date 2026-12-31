/**
 * 报警带提示（`compactionNote`）与工具可见性（`hasToolVisible`）的单元测试。
 * `node tests/notes.test.mjs` 直接跑，不需要运行时。
 *
 * 钉住的是 2026-11-23 那次翻车：桌面里 agent 取不到 `compaction` 服务，
 * 旧文案因此断言"只能由用户执行 /compact"，把明明可用的 `compact_context`（命令桥）判成调不动。
 */
import assert from 'node:assert/strict'
import { bandRationale, compactionNote, createTool, hasToolVisible } from '../lib/index.js'

let checks = 0
const check = (name, fn) => { fn(); checks += 1; console.log(`ok ${checks} - ${name}`) }

check('能拿到 compaction 服务时不提示压缩路径', () => {
  assert.equal(compactionNote({ compactionAvailable: true, bridgeAvailable: true }), undefined)
  assert.equal(compactionNote({ compactionAvailable: true, bridgeAvailable: false }), undefined)
})

check('拿不到服务但 compact_context 可见 → 说命令桥可用，不能说"只能用户手敲"', () => {
  const note = compactionNote({ compactionAvailable: false, bridgeAvailable: true })
  assert.ok(note.includes('compact_context'))
  assert.ok(note.includes('命令桥'))
  assert.ok(note.includes('唤醒'))
  assert.ok(!note.includes('只能由用户执行'))
})

check('两者都没有 → 才说只能用户手敲 /compact', () => {
  const note = compactionNote({ compactionAvailable: false, bridgeAvailable: false })
  assert.ok(note.includes('只能由用户执行 /compact'))
  assert.ok(!note.includes('命令桥'))
})

check('旧文案的那半句「或等命令桥方案」不再出现（它写于命令桥之前，会劝退 agent）', () => {
  for (const bridgeAvailable of [true, false]) {
    const note = compactionNote({ compactionAvailable: false, bridgeAvailable }) ?? ''
    assert.ok(!note.includes('等命令桥方案'))
  }
})

check('命令桥提示说清：调用后结束本轮，唤醒后再处理用户新需求', () => {
  const note = compactionNote({ compactionAvailable: false, bridgeAvailable: true })
  assert.ok(note.includes('结束本轮'), note)
  assert.ok(note.includes('唤醒后再处理'), note)
  assert.match(note, /不要把新需求放在压缩之前/)
})

check('context_usage 工具描述与水位行同向：不再说"优先裁剪而不是压缩"', () => {
  const tool = createTool({}, {})
  const description = tool.description
  assert.ok(!description.includes('prefer archiving conclusions or trimming fat over compacting'), description)
  assert.match(description, /Priority rule/)
  assert.match(description, /call compact_context first/i)
  assert.match(description, /not a reason to skip compaction once a line is crossed/)
})

/** 造一个只有 `tools` 服务的假 ctx。 */
const fakeCtx = (tools) => ({ get: (name) => (name === 'tools' ? tools : undefined) })

check('hasToolVisible：get(name, agent) 命中 → true', () => {
  const ctx = fakeCtx({ get: (name) => (name === 'compact_context' ? { name } : undefined) })
  assert.equal(hasToolVisible(ctx, { ctx: {} }, 'compact_context'), true)
})

check('hasToolVisible：全局视图命中（带 scope 的那次抛错）→ 仍为 true', () => {
  const ctx = fakeCtx({
    get: (name, scope) => {
      if (scope !== undefined) throw new TypeError('bad scope')
      return name === 'compact_context' ? { name } : undefined
    },
  })
  assert.equal(hasToolVisible(ctx, { ctx: {} }, 'compact_context'), true)
})

check('hasToolVisible：工具不存在 → false', () => {
  const ctx = fakeCtx({ get: () => undefined })
  assert.equal(hasToolVisible(ctx, { ctx: {} }, 'compact_context'), false)
})

check('hasToolVisible：两次都抛错 → false（不谎称能用）', () => {
  const ctx = fakeCtx({ get: () => { throw new Error('nope') } })
  assert.equal(hasToolVisible(ctx, { ctx: {} }, 'compact_context'), false)
})

check('hasToolVisible：没有 tools 服务 → false', () => {
  assert.equal(hasToolVisible({ get: () => undefined }, { ctx: {} }, 'compact_context'), false)
  assert.equal(hasToolVisible({}, undefined, 'compact_context'), false)
})

// ── bandRationale：告诉 agent「线为什么画在这儿」 ──
const BANDS_1M = { watchAtTokens: 320_000, actAtTokens: 420_000, autoThresholdTokens: 678_464 }

check('bandRationale 说清腐烂起点（320K 起、420K 后急剧）与当前窗口的两条线', () => {
  const note = bandRationale(BANDS_1M)
  assert.ok(note.includes('320K'))
  assert.ok(note.includes('420K'))
  assert.ok(note.includes('腐烂'))
  assert.ok(note.includes('320K / 420K'))
  assert.ok(note.includes('社区观测'))
  assert.ok(note.includes('引入 bug'), '要说明 420K 之后的实际损害')
})

check('bandRationale 报出报警线比自动线早多少（1M 窗口 = 258K）', () => {
  const note = bandRationale(BANDS_1M)
  assert.ok(note.includes('678K'), '应点名自动压缩线')
  assert.ok(note.includes('早约 258K'), note)
})

check('bandRationale：自动线不比报警线远时不编造"早约"', () => {
  const note = bandRationale({ watchAtTokens: 54_000, actAtTokens: 90_000, autoThresholdTokens: 0 })
  assert.ok(!note.includes('早约'))
  assert.ok(note.includes('由窗口比例或自动线决定'))
})

console.log(`\n${checks} checks passed`)
