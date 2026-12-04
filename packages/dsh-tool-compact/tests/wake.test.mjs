/**
 * 记忆存档 / 排队状态 / 压缩后唤醒 的单元测试。
 * `node tests/wake.test.mjs` 直接跑，不需要 DSH 运行时。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { indexPath, resolveMemoryDir, writeMemory } from '../lib/memory.js'
import { assertWakeSource, buildWakeText, describeWakeFailure, startWakeWatch, wakeAfterCompaction, wakeAgent, wakeAgentReliably } from '../lib/wake.js'
import { addEntry, parkEntry, readState, recordWakeFailure, removeEntry } from '../lib/state.js'
import { createBridge } from '../lib/bridge.js'

// 这个文件会建命令桥，而命令桥的诊断日志按 `$DSH_HOME/logs/` 落盘：
// 改指临时目录，免得每次跑测试都往真实日志里写假记录。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wake-logs-'))

let checks = 0
const check = async (name, fn) => { await fn(); checks += 1; console.log(`ok ${checks} - ${name}`) }
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))

/** 极简事件总线，形状与 cordis ctx 对齐。 */
function makeCtx(commands) {
  const handlers = new Map()
  const ctx = {
    logger: { info() {} },
    commands,
    on(event, fn) {
      const list = handlers.get(event) || []
      list.push(fn)
      handlers.set(event, list)
      return () => {
        handlers.set(event, (handlers.get(event) || []).filter(existing => existing !== fn))
      }
    },
    get(name) { return name === 'commands' ? ctx.commands : undefined },
    emit(event, ...args) {
      for (const fn of [...(handlers.get(event) || [])]) fn(...args)
    },
    listeners(event) { return (handlers.get(event) || []).length },
  }
  return ctx
}

/** 假 agent：记录被投递的 followup 消息。 */
function makeAgent(id) {
  const sent = []
  return {
    id,
    sent,
    followup(message) { sent.push(message) },
  }
}

/** 每次测试一个全新的插件数据目录。 */
function makeDataDir(label) {
  return mkdtempSync(join(tmpdir(), `${label}-`))
}

await check('resolveMemoryDir 优先显式目录，其次 <spillDir>/memory', async () => {
  assert.equal(resolveMemoryDir('/x/y', '/s'), '/x/y')
  assert.equal(resolveMemoryDir('', '/s'), join('/s', 'memory'))
  assert.match(resolveMemoryDir('', ''), /memory$/)
})

await check('writeMemory 落盘并可读回，头部带会话与理由', async () => {
  const dir = makeDataDir('mem-test')
  try {
    const written = writeMemory({
      dir,
      session: { id: 'session-abcdef-123' },
      body: '## 目标\n把插件跑通\n',
      reason: '水到 35%',
    })
    assert.ok(existsSync(written.path))
    assert.match(written.path, /memory-\d{8}-\d{6}-sessiona(-\d+)?\.md$/)
    const text = readFileSync(written.path, 'utf8')
    assert.match(text, /createdAt: /)
    assert.match(text, /session-abcdef-123/)
    assert.match(text, /reason: 水到 35%/)
    assert.match(text, /writtenBy: dsh-tool-compact/)
    assert.match(text, /把插件跑通/)
    assert.ok(written.bytes > 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('writeMemory 同时追加一行到 index.md（时间/会话/理由/首句/文件）', async () => {
  const dir = makeDataDir('mem-index')
  try {
    const first = writeMemory({ dir, session: { id: 'session-aaaa1111' }, body: '# 标题\n\n把结论写在这里\n', reason: '第一次' })
    const second = writeMemory({ dir, session: { id: 'session-aaaa1111' }, body: '第二条记忆\n', reason: '第二次' })
    assert.equal(first.indexPath, indexPath(dir))
    assert.notEqual(first.path, second.path, '同一秒的两次写入不能互相覆盖')
    const index = readFileSync(indexPath(dir), 'utf8')
    assert.match(index, /# Memory index/)
    assert.match(index, /把结论写在这里/)
    assert.match(index, /第一次/)
    assert.match(index, /第二条记忆/)
    assert.match(index, /第二次/)
    assert.equal(index.split('\n').filter(line => line.startsWith('| 20')).length, 2)
    assert.ok(index.includes(second.path.split(/[\\/]/).pop()))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('state：addEntry / removeEntry / parkEntry 往返正确', async () => {
  const dir = makeDataDir('state')
  try {
    addEntry(dir, { sessionId: 's-1', reason: 'r1', memoryPath: 'm1' })
    assert.equal(readState(dir).entries.length, 1)
    assert.equal(readState(dir).entries[0].sessionId, 's-1')
    removeEntry(dir, 's-1')
    assert.equal(readState(dir).entries.length, 0)

    addEntry(dir, { sessionId: 's-2', reason: 'r2' })
    parkEntry(dir, 's-2', 'process restarted')
    const parked = readState(dir)
    assert.equal(parked.entries.length, 0)
    assert.equal(parked.orphans.length, 1)
    assert.equal(parked.orphans[0].reason, 'r2')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('state：同一会话再次排队会清掉旧的 orphan 与唤醒失败标记', async () => {
  const dir = makeDataDir('state-clear')
  try {
    addEntry(dir, { sessionId: 's-3' })
    parkEntry(dir, 's-3', 'timeout')
    recordWakeFailure(dir, { sessionId: 's-3', reason: 'no followup' })
    assert.equal(readState(dir).orphans.length, 1)
    assert.equal(readState(dir).wakeFailure.sessionId, 's-3')

    addEntry(dir, { sessionId: 's-3', reason: 'retry' })
    const after = readState(dir)
    assert.equal(after.orphans.length, 0, 'orphan 应被清掉')
    assert.equal(after.wakeFailure, null, '唤醒失败标记应被清掉')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('state：文件损坏时退回空状态而不抛', async () => {
  const dir = makeDataDir('state-broken')
  try {
    addEntry(dir, { sessionId: 's-4' })
    writeFileSync(join(dir, 'state.json'), '{ not json', 'utf8')
    const state = readState(dir)
    assert.deepEqual(state.entries, [])
    assert.equal(state.wakeFailure, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('buildWakeText：成功时标明 self-triggered 并给出记忆路径', async () => {
  const text = buildWakeText({
    ok: true,
    summary: 'Compacted 12 history items (~900 tokens).',
    memoryPath: 'C:/x/memory-1.md',
    spillPath: 'C:/x/compact-1.jsonl',
    foldedNodes: 12,
    foldedTokens: 900,
    afterTokens: 3000,
    reason: '水到 35%',
  })
  assert.match(text, /^\[cache-resume\] 上下文压缩已完成/)
  assert.match(text, /12 个节点/)
  assert.match(text, /约 900 tokens/)
  assert.match(text, /触发者：\*\*你自己\*\*/)
  assert.match(text, /C:\/x\/memory-1\.md/)
  assert.match(text, /C:\/x\/compact-1\.jsonl/)
  assert.match(text, /水到 35%/)
  assert.match(text, /先 read 这份文件/)
})

await check('buildWakeText：有骨架时报骨架与层目录，没骨架时不许诺"每层另有骨架"', async () => {
  const withSkeleton = buildWakeText({
    ok: true,
    summary: 'Compacted 2 items.',
    spillPath: 'C:/x/compact-1.jsonl',
    skeletonPath: 'C:/x/compact-1.md',
    foldedNodes: 2,
    foldedTokens: 10,
  })
  assert.match(withSkeleton, /C:\/x\/compact-1\.md/)
  assert.match(withSkeleton, /「折叠层」表/)

  const without = buildWakeText({
    ok: true,
    summary: 'Compacted 2 items.',
    spillPath: 'C:/x/compact-1.jsonl',
    skeletonPath: '',
    foldedNodes: 2,
    foldedTokens: 10,
  })
  assert.ok(!without.includes('骨架誊本'), '没写骨架时不能提骨架誊本')
  assert.match(without, /append-only/, '但"原文没丢"这条事实仍要讲')
})

await check('buildWakeText：失败时说明历史未改动，且不假装成功', async () => {
  const text = buildWakeText({
    ok: false,
    summary: 'Compaction could not produce a useful summary.',
    memoryPath: 'C:/x/memory-2.md',
    spillPath: '',
    foldedNodes: 0,
    foldedTokens: 0,
    afterTokens: 0,
    reason: '',
  })
  assert.match(text, /没有成功/)
  assert.match(text, /历史没有被改动/)
  assert.doesNotMatch(text, /压缩已完成/)
  assert.match(text, /C:\/x\/memory-2\.md/)
})

await check('buildWakeText：没给记忆时明确说"这次没有存档"', async () => {
  const text = buildWakeText({ ok: true, summary: '', memoryPath: '', spillPath: '', foldedNodes: 3, foldedTokens: 100, afterTokens: 0, reason: '' })
  assert.match(text, /这次没有记忆存档/)
})

await check('wakeAgent 用 user 角色 + producer-owned 来源投递', async () => {
  const agent = makeAgent('agent-w')
  const result = wakeAgent(agent, 'hello')
  assert.equal(result.delivered, true)
  assert.equal(agent.sent.length, 1)
  const message = agent.sent[0]
  assert.equal(message.role, 'user')
  // v4 会话格式拒收 `kind: 'plugin'`（v3 包裹写法），第三方生产者用 plugin:<包名>。
  assert.equal(message.source.kind, 'plugin:dsh-tool-compact')
  assert.notEqual(message.source.kind, 'plugin')
  assert.equal(message.source.plugin, undefined)
  assert.equal(message.content[0].text, 'hello')
  assert.ok(typeof message.id === 'string' && message.id.length > 0)
})

await check('assertWakeSource：拒收 v3 包裹、接受 producer-owned kind', async () => {
  // 与 DSH session-format-v4 的 source() 同规则：kind 非空字符串且 ≠ 'plugin'。
  assert.throws(() => assertWakeSource({ kind: 'plugin', plugin: 'x' }), /v4/)
  assert.throws(() => assertWakeSource({ kind: '' }), /v4/)
  assert.throws(() => assertWakeSource({}), /v4/)
  assert.throws(() => assertWakeSource(undefined), /v4/)
  assert.doesNotThrow(() => assertWakeSource({ kind: 'plugin:dsh-tool-compact' }))
  assert.doesNotThrow(() => assertWakeSource({ kind: 'user' }))
})

await check('wakeAgent：来源被拒时退回 user 来源再试一次', async () => {
  let calls = 0
  const agent = {
    id: 'agent-r',
    followup(message) {
      calls += 1
      if (calls === 1) throw new Error('unknown source kind')
      assert.equal(message.source.kind, 'user')
    },
  }
  const result = wakeAgent(agent, 'hello')
  assert.equal(result.delivered, true)
  assert.equal(calls, 2)
  assert.match(result.error, /unknown source kind/)
})

await check('wakeAgent：非校验类异常不重投（避免投递两次）', async () => {
  let calls = 0
  const agent = { id: 'agent-x', followup() { calls += 1; throw new Error('driver already disposed') } }
  const result = wakeAgent(agent, 'hello')
  assert.equal(result.delivered, false)
  assert.equal(calls, 1)
})

await check('wakeAgent：没有 followup 入口时安静失败', async () => {
  const result = wakeAgent({ id: 'x' }, 'hello')
  assert.equal(result.delivered, false)
  assert.match(result.error, /followup/)
})

await check('wakeAfterCompaction：wake=false 时不唤醒', async () => {
  const agent = makeAgent('agent-d')
  const result = await wakeAfterCompaction({ agent, settings: { wake: false }, view: { ok: true } })
  assert.equal(result.delivered, false)
  assert.equal(result.skipped, 'disabled')
  assert.equal(agent.sent.length, 0)
})

await check('wakeAfterCompaction：失败 + wakeOnFailure=false 时不唤醒', async () => {
  const agent = makeAgent('agent-f')
  const result = await wakeAfterCompaction({ agent, settings: { wake: true, wakeOnFailure: false }, view: { ok: false } })
  assert.equal(result.delivered, false)
  assert.equal(result.skipped, 'failed-compaction')
  assert.equal(agent.sent.length, 0)
})

await check('wakeAgentReliably：resolveAgent 第一次返回空，第二次拿到活体后投递成功', async () => {
  let attempts = 0
  const live = makeAgent('agent-live')
  const result = await wakeAgentReliably({
    agent: undefined,
    resolveAgent: () => {
      attempts += 1
      return attempts === 1 ? undefined : live
    },
    text: 'hi',
    retries: 3,
    backoffMs: [1],
    verifyMs: 0,
  })
  assert.equal(result.delivered, true)
  assert.equal(live.sent.length, 1)
})

await check('命令桥压缩成功后：唤醒一次、带上记忆路径、排队项从状态文件移除', async () => {
  const dataDir = makeDataDir('wake-bridge')
  const spillDir = makeDataDir('wake-bridge-spill')
  try {
    const ctx = makeCtx({
      async execute() {
        return { commandId: 'c1', result: { kind: 'success', text: 'Compacted 7 history items (~700 tokens).' } }
      },
    })
    const bridge = createBridge(ctx, {
      bridgeRetries: 0,
      bridgeTimeoutMs: 5000,
      spill: false,
      spillDir: dataDir,
      wake: true,
      wakeDelayMs: 0,
      wakeRetries: 0,
      wakeVerifyMs: 0,
    })
    const agent = makeAgent('agent-bridge')
    const session = { id: 'session-bridge', eventAt: () => undefined }
    bridge.queue(agent, {
      reason: 'unit wake',
      spillDir,
      spill: false,
      session,
      memoryPath: 'C:/mem/memory-9.md',
    })
    assert.equal(readState(dataDir).entries.length, 1, '排队项应先落盘')
    ctx.emit('agent/status', { agent, status: 'idle' })
    await wait(300)
    assert.equal(agent.sent.length, 1, '应当唤醒一次')
    const text = agent.sent[0].content[0].text
    assert.match(text, /cache-resume/)
    assert.match(text, /你自己/)
    assert.match(text, /C:\/mem\/memory-9\.md/)
    assert.match(text, /unit wake/)
    const state = readState(dataDir)
    assert.equal(state.entries.length, 0, '执行完应移除排队项')
    assert.equal(state.orphans.length, 0, '正常执行不该留下 orphan')
    assert.equal(state.wakeFailure, null)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(spillDir, { recursive: true, force: true })
  }
})

await check('命令桥压缩失败也会唤醒（默认 wakeOnFailure=true）', async () => {
  const dataDir = makeDataDir('wake-bridge-fail')
  try {
    const ctx = makeCtx({
      async execute() {
        return { commandId: 'c2', result: { kind: 'error', text: 'Compaction could not produce a useful summary.' } }
      },
    })
    const bridge = createBridge(ctx, {
      bridgeRetries: 0,
      bridgeTimeoutMs: 5000,
      spill: false,
      spillDir: dataDir,
      wake: true,
      wakeDelayMs: 0,
      wakeRetries: 0,
      wakeVerifyMs: 0,
    })
    const agent = makeAgent('agent-bridge-fail')
    bridge.queue(agent, { reason: '', spillDir: dataDir, spill: false, session: { id: 's', eventAt: () => undefined } })
    ctx.emit('agent/status', { agent, status: 'idle' })
    await wait(300)
    assert.equal(agent.sent.length, 1)
    assert.match(agent.sent[0].content[0].text, /没有成功/)
    assert.match(agent.sent[0].content[0].text, /历史没有被改动/)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

await check('命令桥 wake=false 时不唤醒', async () => {
  const dataDir = makeDataDir('wake-bridge-nowake')
  let calls = 0
  try {
    const ctx = makeCtx({ async execute() { calls += 1; return { result: { kind: 'success', text: 'ok' } } } })
    const bridge = createBridge(ctx, { bridgeRetries: 0, bridgeTimeoutMs: 5000, spill: false, spillDir: dataDir, wake: false })
    const agent = makeAgent('agent-bridge-nowake')
    bridge.queue(agent, { reason: '', spillDir: dataDir, spill: false, session: { id: 's2', eventAt: () => undefined } })
    ctx.emit('agent/status', { agent, status: 'idle' })
    await wait(300)
    assert.equal(calls, 1, '/compact 仍然执行')
    assert.equal(agent.sent.length, 0, '但不唤醒')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

await check('唤醒投递不出去时：把失败写进状态文件（供下次注入提醒 agent）', async () => {
  const dataDir = makeDataDir('wake-fail-record')
  try {
    const ctx = makeCtx({
      async execute() { return { result: { kind: 'success', text: 'ok' } } },
    })
    const bridge = createBridge(ctx, {
      bridgeRetries: 0,
      bridgeTimeoutMs: 5000,
      spill: false,
      spillDir: dataDir,
      wake: true,
      wakeDelayMs: 0,
      wakeRetries: 0,
      wakeVerifyMs: 0,
    })
    // 没有 followup 的 agent → 投递必然失败
    const agent = { id: 'agent-no-followup' }
    bridge.queue(agent, { reason: 'r', spillDir: dataDir, spill: false, session: { id: 's-fail', eventAt: () => undefined } })
    ctx.emit('agent/status', { agent, status: 'idle' })
    await wait(300)
    const state = readState(dataDir)
    assert.notEqual(state.wakeFailure, null, '失败必须留痕')
    assert.equal(state.wakeFailure.sessionId, 's-fail')
    assert.match(state.wakeFailure.reason, /followup/)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

// ── 唤醒投递验证（0.3.4）：只有会话日志里的 user/message 才算真的叫醒了 ──────────

await check('startWakeWatch：看到 id 相同的 user/message 才判成功', async () => {
  const events = makeCtx({})
  const watch = startWakeWatch({ events, sessionId: 'session-w', messageId: 'msg-1', timeoutMs: 500 })
  events.emit('session/event', { id: 'session-w' }, {
    type: 'agent/inbox/spliced',
    data: { target: 'next-turn', inserted: [{ id: 'msg-1' }] },
  })
  events.emit('session/event', { id: 'session-w' }, { type: 'user/message', data: { id: 'msg-1' } })
  const verdict = await watch.result
  assert.equal(verdict.verified, true)
  assert.equal(verdict.stage, 'history')
})

await check('startWakeWatch：只进收件箱、没进历史 → 判失败且 stage=inserted（中毒特征）', async () => {
  const events = makeCtx({})
  const watch = startWakeWatch({ events, sessionId: 'session-w', messageId: 'msg-2', timeoutMs: 120 })
  events.emit('session/event', { id: 'session-w' }, {
    type: 'agent/inbox/spliced',
    data: { target: 'next-turn', inserted: [{ id: 'msg-2' }] },
  })
  const verdict = await watch.result
  assert.equal(verdict.verified, false, '进箱不等于进历史')
  assert.equal(verdict.stage, 'inserted')
  assert.ok(verdict.elapsedMs >= 100)
})

await check('startWakeWatch：别的会话 / 别的消息 id 都不算数', async () => {
  const events = makeCtx({})
  const watch = startWakeWatch({ events, sessionId: 'session-w', messageId: 'msg-3', timeoutMs: 120 })
  events.emit('session/event', { id: 'session-other' }, { type: 'user/message', data: { id: 'msg-3' } })
  events.emit('session/event', { id: 'session-w' }, { type: 'user/message', data: { id: 'msg-other' } })
  const verdict = await watch.result
  assert.equal(verdict.verified, false)
  assert.equal(verdict.stage, 'none')
})

await check('startWakeWatch：被回合领取（claimed）会把 stage 提前说明', async () => {
  const events = makeCtx({})
  const watch = startWakeWatch({ events, sessionId: 's', messageId: 'm', timeoutMs: 120 })
  events.emit('agent/inbox/claimed', { message: { id: 'm' }, turn: 1 })
  const verdict = await watch.result
  assert.equal(verdict.stage, 'claimed')
  assert.equal(verdict.verified, false)
})

await check('startWakeWatch：看不到事件总线 / 关掉验证时判"无法判定"而不是失败', async () => {
  const noBus = await startWakeWatch({ sessionId: 's', messageId: 'm', timeoutMs: 50 }).result
  assert.equal(noBus.verified, undefined)
  assert.equal(noBus.stage, 'unwatchable')
  const disabled = await startWakeWatch({ events: makeCtx({}), sessionId: 's', messageId: 'm', timeoutMs: 0 }).result
  assert.equal(disabled.verified, undefined, 'wakeVerifyMs=0 是关掉验证，不是失败')
})

await check('wakeAgentReliably：投递后看到 user/message → verified=true，且只投一次', async () => {
  const events = makeCtx({})
  const agent = makeAgent('agent-v')
  agent.session = { id: 'session-v' }
  const pending = wakeAgentReliably({ agent, text: 'hi', events, verifyMs: 500, retries: 0 })
  await wait(20)
  assert.equal(agent.sent.length, 1)
  events.emit('session/event', { id: 'session-v' }, { type: 'user/message', data: { id: agent.sent[0].id } })
  const result = await pending
  assert.equal(result.delivered, true)
  assert.equal(result.verified, true)
  assert.equal(result.stage, 'history')
  assert.equal(agent.sent.length, 1)
})

await check('wakeAgentReliably：投递成功但没进历史 → verified=false，且不重投（避免两条唤醒）', async () => {
  const events = makeCtx({})
  const agent = makeAgent('agent-nv')
  agent.session = { id: 'session-nv' }
  const result = await wakeAgentReliably({
    agent, text: 'hi', events, verifyMs: 100, retries: 3, backoffMs: [1],
  })
  assert.equal(result.delivered, true)
  assert.equal(result.verified, false)
  assert.equal(agent.sent.length, 1, '未确认不等于要重投')
  assert.match(describeWakeFailure(result), /没有进入会话历史/)
})

await check('命令桥：唤醒进历史后不留失败标记', async () => {
  const dataDir = makeDataDir('wake-bridge-verified')
  try {
    const ctx = makeCtx({ async execute() { return { result: { kind: 'success', text: 'ok' } } } })
    const bridge = createBridge(ctx, {
      bridgeRetries: 0, bridgeTimeoutMs: 5000, spill: false, spillDir: dataDir,
      wake: true, wakeDelayMs: 0, wakeRetries: 0, wakeVerifyMs: 400,
    })
    const agent = makeAgent('agent-ok')
    bridge.queue(agent, { reason: '', spillDir: dataDir, spill: false, session: { id: 'sess-ok' } })
    ctx.emit('agent/status', { agent, status: 'idle' })
    await wait(120)
    assert.equal(agent.sent.length, 1)
    ctx.emit('session/event', { id: 'sess-ok' }, { type: 'user/message', data: { id: agent.sent[0].id } })
    await wait(200)
    const state = readState(dataDir)
    assert.equal(state.wakeFailure, null, '真叫醒了就不该留失败标记')
    assert.equal(state.entries.length, 0)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

await check('命令桥：唤醒没进历史 → 写 wakeFailure，说明"没被叫醒"', async () => {
  const dataDir = makeDataDir('wake-bridge-unverified')
  try {
    const ctx = makeCtx({ async execute() { return { result: { kind: 'success', text: 'ok' } } } })
    const bridge = createBridge(ctx, {
      bridgeRetries: 0, bridgeTimeoutMs: 5000, spill: false, spillDir: dataDir,
      wake: true, wakeDelayMs: 0, wakeRetries: 0, wakeVerifyMs: 100,
    })
    const agent = makeAgent('agent-nv2')
    bridge.queue(agent, { reason: 'r', spillDir: dataDir, spill: false, session: { id: 'sess-nv' } })
    ctx.emit('agent/status', { agent, status: 'idle' })
    await wait(450)
    const state = readState(dataDir)
    assert.notEqual(state.wakeFailure, null, '没确认就得留痕')
    assert.equal(state.wakeFailure.sessionId, 'sess-nv')
    assert.match(state.wakeFailure.reason, /没有进入会话历史|收件箱/)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

// ── 0.3.5：区分「排队中（agent 正忙）」与「疑似拒收」 ─────────────────────────────
// 实测（2026-11-23 04:33）：唤醒比另一个回合晚 553ms 入队，139.3s 后才被下个回合领走；
// 0.3.4 在 10s 窗口到期时只看到 inserted，把一次正常排队记成了 wakeFailure。

await check('startWakeWatch：inserted 之后被 claim，stage 应升级成 claimed', async () => {
  const events = makeCtx({})
  const watch = startWakeWatch({ events, sessionId: 's', messageId: 'm', timeoutMs: 120 })
  events.emit('session/event', { id: 's' }, { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'm' }] } })
  events.emit('agent/inbox/claimed', { message: { id: 'm' }, turn: 1 })
  const verdict = await watch.result
  assert.equal(verdict.stage, 'claimed', 'claim 是最靠后的证据，不能被 inserted 覆盖')
  assert.equal(verdict.verified, false)
})

await check('startWakeWatch：投递时 agent 正忙 → deferred（排队中），不是失败', async () => {
  const events = makeCtx({})
  const watch = startWakeWatch({
    events, sessionId: 's', messageId: 'm', timeoutMs: 100, busyAtDelivery: true,
  })
  events.emit('session/event', { id: 's' }, { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'm' }] } })
  const verdict = await watch.result
  assert.equal(verdict.verified, false)
  assert.equal(verdict.deferred, true, '正忙是 next-turn 投递的设计行为')
  assert.equal(verdict.stage, 'inserted')
  const confirmed = await watch.confirm
  assert.equal(confirmed.deferred, true, '没开长尾窗口时应直接落到同一判定')
})

await check('startWakeWatch：长尾窗口里被领走 → confirm 报 verified + late', async () => {
  const events = makeCtx({})
  const watch = startWakeWatch({
    events, sessionId: 's', messageId: 'm', timeoutMs: 80, tailMs: 400, busyAtDelivery: true,
  })
  events.emit('session/event', { id: 's' }, { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'm' }] } })
  const primary = await watch.result
  assert.equal(primary.deferred, true)
  await wait(60)
  events.emit('session/event', { id: 's' }, { type: 'user/message', data: { id: 'm' } })
  const late = await watch.confirm
  assert.equal(late.verified, true)
  assert.equal(late.stage, 'history')
  assert.equal(late.late, true)
  assert.ok(late.elapsedMs >= 100)
})

await check('startWakeWatch：长尾到期仍卡在收件箱 → confirm 报 parked', async () => {
  const events = makeCtx({})
  const watch = startWakeWatch({
    events, sessionId: 's', messageId: 'm', timeoutMs: 60, tailMs: 150, busyAtDelivery: true,
  })
  events.emit('session/event', { id: 's' }, { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'm' }] } })
  await watch.result
  const late = await watch.confirm
  assert.equal(late.parked, true)
  assert.equal(late.verified, false)
  assert.match(describeWakeFailure({ ...late, delivered: true }), /没有[^。]*回合把它领走/)
})

await check('startWakeWatch：到期时 agent 已空闲 → 仍按疑似拒收判（坑 14 形状）', async () => {
  const events = makeCtx({})
  const watch = startWakeWatch({
    events, sessionId: 's', messageId: 'm', timeoutMs: 80, getStatus: () => 'idle',
  })
  events.emit('session/event', { id: 's' }, { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'm' }] } })
  const verdict = await watch.result
  assert.equal(verdict.deferred, false)
  assert.equal(verdict.agentBusy, false)
  assert.match(describeWakeFailure({ ...verdict, delivered: true }), /没有进入会话历史/)
})

await check('wakeAgentReliably：agent 正忙时日志写 queued，不写 delivered', async () => {
  const events = makeCtx({})
  const agent = makeAgent('agent-busy')
  agent.status = 'running'
  agent.session = { id: 'session-busy' }
  const lines = []
  const result = await wakeAgentReliably({
    agent, text: 'hi', events, verifyMs: 60, retries: 0, tailMs: 0, log: line => lines.push(line),
  })
  assert.equal(result.delivered, true)
  assert.equal(result.deferred, true)
  assert.ok(lines.some(line => line.includes('wake queued')), '正忙时不能说自己叫醒了')
  assert.ok(!lines.some(line => line.includes('wake delivered')), '也不能声称投递已验证')
})

await check('命令桥：agent 正忙 → 不写 wakeFailure；长尾进历史后状态仍干净', async () => {
  const dataDir = makeDataDir('wake-bridge-deferred')
  try {
    const ctx = makeCtx({ async execute() { return { result: { kind: 'success', text: 'ok' } } } })
    const bridge = createBridge(ctx, {
      bridgeRetries: 0, bridgeTimeoutMs: 5000, spill: false, spillDir: dataDir,
      wake: true, wakeDelayMs: 0, wakeRetries: 0, wakeVerifyMs: 80, wakeTailMs: 400,
    })
    const agent = makeAgent('agent-deferred')
    agent.status = 'running'
    bridge.queue(agent, { reason: 'r', spillDir: dataDir, spill: false, session: { id: 'sess-deferred' } })
    ctx.emit('agent/status', { agent, status: 'idle' })
    await wait(250)
    assert.equal(readState(dataDir).wakeFailure, null, '正忙导致的排队不该留失败标记')
    assert.equal(agent.sent.length, 1)
    ctx.emit('session/event', { id: 'sess-deferred' }, { type: 'user/message', data: { id: agent.sent[0].id } })
    await wait(250)
    assert.equal(readState(dataDir).wakeFailure, null, '长尾确认进历史后也不该留痕')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

await check('命令桥：正忙且长尾到期仍卡在收件箱 → 才写 wakeFailure，且说明是"没被领走"', async () => {
  const dataDir = makeDataDir('wake-bridge-parked')
  try {
    const ctx = makeCtx({ async execute() { return { result: { kind: 'success', text: 'ok' } } } })
    const bridge = createBridge(ctx, {
      bridgeRetries: 0, bridgeTimeoutMs: 5000, spill: false, spillDir: dataDir,
      wake: true, wakeDelayMs: 0, wakeRetries: 0, wakeVerifyMs: 60, wakeTailMs: 150,
    })
    const agent = makeAgent('agent-parked')
    agent.status = 'running'
    bridge.queue(agent, { reason: 'r', spillDir: dataDir, spill: false, session: { id: 'sess-parked' } })
    ctx.emit('agent/status', { agent, status: 'idle' })
    await wait(600)
    const state = readState(dataDir)
    assert.notEqual(state.wakeFailure, null, '长尾到头仍未进历史就必须留痕')
    assert.equal(state.wakeFailure.sessionId, 'sess-parked')
    assert.match(state.wakeFailure.reason, /收件箱/)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

console.log(`\n${checks} checks passed`)
