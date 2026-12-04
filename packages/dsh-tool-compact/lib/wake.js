/**
 * 压缩后唤醒：压缩把 agent 的记忆连同"我正在干什么"一起折走了，
 * 回合也早已结束——不叫醒它，它就停在那里等人。
 *
 * 唤醒用的是 `agent.followup(message)`（DSH agent-loop 的公开入口）：
 *   · agent 空闲时 → 直接开一个新回合；
 *   · 维护任务（`/compact` 就跑在 `runMaintenance` 里）尚未收敛时 → 锁存唤醒，
 *     收敛后自动重放（agent-loop/src/agent.ts `wakeDriver`）。
 * 所以这条消息一定落在压缩检查点**之后**，不会被打包进摘要。
 *
 * 消息里必须写清三件事，否则 agent 会以为用户在跟它说话：
 *   1. 这是压缩唤醒，不是用户输入；
 *   2. 触发者是它自己（self-triggered）；
 *   3. 记忆存档的绝对路径。
 *
 * @module dsh-tool-compact/wake
 */

/**
 * 一条唤醒消息的来源标记：与真实用户输入区分开。
 *
 * 必须是 v4 会话格式认可的「producer-owned kind」：`kind` 非空且不等于 `'plugin'`。
 * `{ kind: 'plugin', plugin: '…' }` 是 v3 时代的插件包裹写法，v4 里会被
 * `format v4 message requires a producer-owned source kind` 拒收——而且拒收发生在
 * 消息进箱之后、被 splice 进会话的那一刻，`followup` 自己不会抛错，
 * 于是这条消息卡在 agent 的内存收件箱里，之后每个回合都失败一次。
 * 第三方插件按 v3→v4 迁移约定写成 `plugin:<包名>`。
 */
const WAKE_SOURCE = Object.freeze({ kind: 'plugin:dsh-tool-compact' })

/** 退化来源：极少数消费方不接受未知 kind 时兜底。 */
const FALLBACK_SOURCE = Object.freeze({ kind: 'user' })

/**
 * v4 来源自检。规则逐字抄自 DSH 的校验器
 * （`lib/types/message-sources.js` 的 `source()`）：
 *
 *   kind 必须是非空字符串，且 `!== 'plugin'`；否则抛
 *   `SessionFormatError: format v4 message requires a producer-owned source kind`。
 *
 * 为什么要在加载期自检：那条拒收发生在**消息进箱之后、被 splice 进会话的那一刻**，
 * `agent.followup()` 早已正常返回。后果不是"这一条唤醒丢了"，而是
 * **之后每个回合都失败一次、且坏消息永远写不进磁盘**（只能重启 DSH）。
 * 也就是说，把 kind 写回 v3 的 `'plugin'` 是一个能让用户会话永久卡死的错误，
 * 必须在它能发生之前拦住：此时插件直接加载失败（可见），而不是静默埋炸弹。
 *
 * @param source - 待投递消息的 `source` 字段。
 */
export function assertWakeSource(source) {
  const kind = source === null || typeof source !== 'object' ? undefined : source.kind
  if (typeof kind !== 'string' || kind.length === 0 || kind === 'plugin') {
    throw new Error(
      `[dsh-tool-compact] 唤醒消息来源不符合 v4 规范：kind 必须是非空字符串且不等于 'plugin'`
      + `（当前 ${JSON.stringify(kind)}）；旧写法 {kind:'plugin',plugin:'…'} 会让会话永久卡死`,
    )
  }
}

assertWakeSource(WAKE_SOURCE)
assertWakeSource(FALLBACK_SOURCE)

/** 把任意异常折成一行文本。 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 组装唤醒消息正文。
 * @param view - `{ ok, summary, memoryPath, spillPath, foldedNodes, foldedTokens, afterTokens, reason }`。
 * @returns 一段纯文本。
 */
export function buildWakeText(view) {
  const lines = []
  if (view.ok) {
    const parts = []
    if (view.foldedNodes > 0) parts.push(`${view.foldedNodes} 个节点`)
    if (view.foldedTokens > 0) parts.push(`约 ${view.foldedTokens} tokens`)
    lines.push(
      `[cache-resume] 上下文压缩已完成${parts.length > 0 ? `（折叠了 ${parts.join(' / ')}）` : ''}。`,
    )
  } else {
    lines.push(`[cache-resume] 上下文压缩没有成功：${view.summary || '未知原因'}。历史没有被改动。`)
  }
  lines.push('')
  lines.push('- 触发者：**你自己**（你调用了 compact_context；不是用户，也不是 DSH 自动压缩）')
  if (typeof view.afterTokens === 'number' && view.afterTokens > 0) {
    lines.push(`- 现在上下文约 ${view.afterTokens} tokens`)
  }
  if (typeof view.reason === 'string' && view.reason.length > 0) {
    lines.push(`- 你压缩前写下的理由：${view.reason}`)
  }
  if (typeof view.memoryPath === 'string' && view.memoryPath.length > 0) {
    lines.push(`- 你的记忆存档：${view.memoryPath}`)
    lines.push('  → 先 read 这份文件，再继续工作。')
  } else {
    lines.push('- 这次没有记忆存档（你调用时没带 memory 参数）。')
  }
  if (typeof view.spillPath === 'string' && view.spillPath.length > 0) {
    lines.push(`- 被折叠的原始事件：${view.spillPath}（只建议 grep，别整份 read）`)
  }
  if (typeof view.skeletonPath === 'string' && view.skeletonPath.length > 0) {
    lines.push(`- 这层的骨架誊本（一行一个事件、可安全 grep，行尾 @k = 原始文件第 k 行）：${view.skeletonPath}`)
    lines.push('- 折叠不会删除原文：会话日志是 append-only 的，这一层的原文在磁盘上；层目录见记忆目录 index.md 的「折叠层」表。')
  } else {
    // 没写骨架（spill 关闭或写失败）时不能许诺"每层另有骨架"。
    lines.push('- 折叠不会删除原文：会话日志是 append-only 的，被折掉的事件仍在磁盘上，可用 grep/read 回查。')
  }
  lines.push('')
  if (view.ok) {
    lines.push('请接着存档里的「下一步第一动作」继续之前未完成的工作，不用向用户复述压缩过程。')
  } else {
    lines.push('可以直接继续之前的工作；若确实需要压缩，排除原因后再调一次 compact_context。')
  }
  return lines.join('\n')
}

/**
 * 只有"来源被拒绝"这类校验错误才值得换一种来源重试。
 * 其它异常可能发生在消息已经进箱之后（例如唤醒驱动失败），重试会导致投递两次。
 * @param error - 首次 followup 抛出的异常。
 * @returns 是否安全重试。
 */
function shouldRetryWithFallback(error) {
  return /source|kind|schema|invalid|parse|decode|unknown/i.test(messageOf(error))
}

/**
 * 组装一条唤醒消息（含 v4 来源标记）。
 * @param text - 正文。
 * @returns `{ message, messageId }`。
 */
export function buildWakeMessage(text) {
  const messageId = globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `wake-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const message = {
    id: messageId,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { ...WAKE_SOURCE },
  }
  return { message, messageId }
}

/**
 * 投递一条已组装好的唤醒消息。
 * 只有"来源被拒"这类校验错误才换 `user` 来源重投一次（其它异常可能发生在进箱之后，
 * 重投会导致投递两次）。
 * @param agent - 目标 agent（DSH 的 Agent 实例）。
 * @param message - `buildWakeMessage` 的产物。
 * @returns `{ delivered, error? }`。
 */
export function deliverWake(agent, message) {
  if (agent === null || agent === undefined || typeof agent.followup !== 'function') {
    return { delivered: false, error: 'agent.followup 不可用（本 profile 的 agent 没有驱动入口）' }
  }
  try {
    agent.followup({ ...message, source: { ...WAKE_SOURCE } })
    return { delivered: true }
  } catch (error) {
    if (!shouldRetryWithFallback(error)) return { delivered: false, error: messageOf(error) }
    try {
      agent.followup({ ...message, source: { ...FALLBACK_SOURCE } })
      return { delivered: true, error: messageOf(error) }
    } catch (retryError) {
      return { delivered: false, error: `${messageOf(error)} / ${messageOf(retryError)}` }
    }
  }
}

/**
 * 投递一条唤醒消息（便捷入口）。
 * @param agent - 要唤醒的 agent。
 * @param text - 消息正文。
 * @returns `{ delivered, messageId?, error? }`。
 */
export function wakeAgent(agent, text) {
  const { message, messageId } = buildWakeMessage(text)
  const outcome = deliverWake(agent, message)
  return outcome.delivered
    ? { delivered: true, messageId, error: outcome.error }
    : { delivered: false, error: outcome.error }
}

/** 简单延时。 */
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * 唤醒投递走到的步骤：
 *   none     → 什么都没看到（多半是消息根本没进会话）；
 *   inserted → 进了收件箱（`agent/inbox/spliced` 已落盘）；
 *   claimed  → 被某个回合从收件箱领走（`agent/inbox/claimed`）；
 *   history  → 变成了 `user/message`，真正进入会话历史（**唯一算成功的**）。
 */
export const WAKE_STAGES = Object.freeze(['none', 'inserted', 'claimed', 'history'])

/** 长尾观察的默认窗口：agent 正忙时，唤醒要等当前回合收尾才可能被领走。 */
export const DEFAULT_WAKE_TAIL_MS = 5 * 60 * 1000

/** 读一个对象的 `status`（`agent.status` 是公开 getter：idle / running）。 */
function statusOfSafe(getStatus) {
  try {
    const status = typeof getStatus === 'function' ? getStatus() : undefined
    return typeof status === 'string' ? status : undefined
  } catch {
    return undefined
  }
}

/**
 * 盯着会话事件，判定唤醒消息到底走到了哪一步。
 *
 * 为什么不能只看 `followup` 有没有抛错（也不能只看 `agent.status` 变成 running）：
 * 它是 fire-and-forget。0.3.2 之前那次事故里 `followup` 正常返回、桥日志写着
 * `wake delivered (attempt 1/4, running=true)`，但消息来源被 v4 校验拒收，
 * 回合在把 `user/message` 写进历史之前就死了——之后每一轮都死一次，只能重启。
 * 所以真正的绿灯只有一个：**会话日志里出现了 id 等于这条唤醒的 `user/message` 事件**。
 *
 * 0.3.4 的实测暴露了第二种结局：消息**健康**，但入队时刚好有别的回合开着
 * （2026-11-23 04:33 那次：turn 37 比唤醒早 553ms 开始，唤醒 139.3s 后才被 turn 38 领走）。
 * 那时 10s 到期只能看到 `inserted`，于是一次正常排队被记成了 `wakeFailure`。
 * 所以判定分成两档：
 *   · **deferred（排队中）**：到期时 agent 仍 `running`（投递时已忙，或到期时在跑）——
 *     消息只能等下一个回合开头被 claim，这是 `next-turn` 投递的**设计行为**，不是失败；
 *     此时挂长尾 watcher（`tailMs`），它真的进历史就记 `confirmed late`，一直没进才记 `parked`。
 *   · **suspicious（疑似拒收）**：到期时 agent 已经 `idle` 却仍卡在 `inserted`——
 *     那才是坑 14 的形状（回合开不起来，消息永远留在收件箱里）。
 *
 * @param deps - `{ events, sessionId, messageId, timeoutMs, tailMs, busyAtDelivery, getStatus }`；
 *   `events` 是挂到 `ctx.root` 的事件总线；`getStatus` 返回 `agent.status`。
 * @returns `{ result, confirm, stop }`：
 *   `result` = 主判定（`{ verified, stage, elapsedMs, deferred? }`，`verified` 为 `undefined`
 *   表示这个环境看不到会话事件，无法判定）；`confirm` = 长尾终局（`{ ..., late? }` 或 `{ ..., parked? }`）。
 */
export function startWakeWatch(deps) {
  const events = deps === null || deps === undefined ? undefined : deps.events
  const messageId = deps === null || deps === undefined ? undefined : deps.messageId
  const sessionId = deps === null || deps === undefined ? undefined : deps.sessionId
  const timeoutMs = deps !== null && deps !== undefined && Number.isFinite(deps.timeoutMs)
    ? Math.max(0, deps.timeoutMs)
    : 2500
  const tailMs = deps !== null && deps !== undefined && Number.isFinite(deps.tailMs)
    ? Math.max(0, deps.tailMs)
    : 0
  const busyAtDelivery = deps !== null && deps !== undefined && deps.busyAtDelivery === true
  const getStatus = deps === null || deps === undefined ? undefined : deps.getStatus
  const watchable = events !== null && events !== undefined && typeof events.on === 'function'

  const skipped = (verdict) => ({
    result: Promise.resolve(verdict),
    confirm: Promise.resolve(verdict),
    stop() {},
  })
  if (!watchable || typeof messageId !== 'string' || typeof sessionId !== 'string' || sessionId.length === 0) {
    return skipped({ verified: undefined, stage: 'unwatchable', elapsedMs: 0 })
  }
  if (timeoutMs === 0) {
    // `wakeVerifyMs: 0` = 关掉验证（测试与极简 profile 用），不能当成"失败"。
    return skipped({ verified: undefined, stage: 'unverified', elapsedMs: 0 })
  }

  const startedAt = Date.now()
  let stage = 'none'
  let primarySettled = false
  let confirmSettled = false
  let primaryResolve
  let confirmResolve
  const result = new Promise((resolve) => { primaryResolve = resolve })
  const confirm = new Promise((resolve) => { confirmResolve = resolve })
  const disposers = []
  let primaryTimer
  let tailTimer

  const elapsed = () => Date.now() - startedAt

  const unsubscribe = () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 退订失败不影响判定结果
      }
    }
    disposers.length = 0
  }

  const clearTimers = () => {
    if (primaryTimer !== undefined) clearTimeout(primaryTimer)
    if (tailTimer !== undefined) clearTimeout(tailTimer)
    primaryTimer = undefined
    tailTimer = undefined
  }

  function settleConfirm(verdict) {
    if (confirmSettled) return
    confirmSettled = true
    clearTimers()
    unsubscribe()
    confirmResolve(verdict)
  }

  function settlePrimary(verdict) {
    if (primarySettled) return
    primarySettled = true
    if (primaryTimer !== undefined) clearTimeout(primaryTimer)
    primaryTimer = undefined
    primaryResolve(verdict)
    if (verdict.deferred === true && tailMs > 0) {
      // 长尾：消息仍可能在下个回合开头被领走，这才是它最终有没有到的答案。
      tailTimer = setTimeout(() => settleConfirm({
        verified: false,
        stage,
        elapsedMs: elapsed(),
        parked: true,
        deferred: true,
      }), tailMs)
      return
    }
    settleConfirm(verdict)
  }

  primaryTimer = setTimeout(() => {
    const busy = busyAtDelivery || statusOfSafe(getStatus) === 'running'
    if (busy) {
      settlePrimary({ verified: false, stage, elapsedMs: elapsed(), deferred: true, agentBusy: true })
      return
    }
    settlePrimary({ verified: false, stage, elapsedMs: elapsed(), deferred: false, agentBusy: false })
  }, timeoutMs)

  const onSessionEvent = (subject, event) => {
    if (subject !== null && subject !== undefined && subject.id !== sessionId) return
    if (event === null || typeof event !== 'object') return
    const data = event.data
    if (data === null || typeof data !== 'object') return
    if (event.type === 'agent/inbox/spliced' && Array.isArray(data.inserted)) {
      const hit = data.inserted.some(message => message !== null
        && typeof message === 'object' && message.id === messageId)
      if (hit && stage === 'none') stage = 'inserted'
      return
    }
    if (event.type === 'user/message' && data.id === messageId) {
      stage = 'history'
      if (!primarySettled) settlePrimary({ verified: true, stage, elapsedMs: elapsed() })
      else settleConfirm({ verified: true, stage, elapsedMs: elapsed(), late: true })
    }
  }

  const onClaimed = (payload) => {
    const message = payload === null || payload === undefined ? undefined : payload.message
    if (message === null || typeof message !== 'object' || message.id !== messageId) return
    if (stage === 'none' || stage === 'inserted') stage = 'claimed'
  }

  disposers.push(events.on('session/event', onSessionEvent))
  disposers.push(events.on('agent/inbox/claimed', onClaimed))

  const stop = () => {
    if (!primarySettled) settlePrimary({ verified: false, stage, elapsedMs: elapsed() })
    settleConfirm({ verified: false, stage, elapsedMs: elapsed() })
  }
  return { result, confirm, stop }
}

/**
 * 观察 agent 是否真的开始跑：`followup` 是 fire-and-forget，
 * 消息进箱和"回合被驱动起来"是两件事，前者我们能保证，后者只能看状态。
 * @param agent - 目标 agent。
 * @param timeoutMs - 最多等多久。
 * @returns true=已 running；false=超时仍未 running；undefined=该对象没有 status（测试替身）。
 */
async function observeRunning(agent, timeoutMs) {
  let status
  try {
    status = agent === null || agent === undefined ? undefined : agent.status
  } catch {
    return false
  }
  if (typeof status !== 'string') return undefined
  if (status === 'running') return true
  const deadline = Date.now() + Math.max(0, timeoutMs)
  while (Date.now() < deadline) {
    await delay(100)
    try {
      if (agent.status === 'running') return true
    } catch {
      return false
    }
  }
  return false
}

/**
 * 可靠投递：每次都重新解析活体 agent，失败重试，投递后验证消息是否真的进了历史。
 *
 * 注意重试的边界：**只有投递本身失败（抛异常）才重投**。一旦消息进了收件箱，
 * 重投会变成两条唤醒，所以"投递成功但没进历史"只报告、不重投。
 * @param deps - `{ agent, resolveAgent, events, sessionId, text, log, retries, backoffMs, verifyMs, tailMs }`。
 * @returns `{ delivered, verified, stage, elapsedMs?, messageId?, error?, agent, deferred?, confirm? }`。
 */
export async function wakeAgentReliably(deps) {
  const { agent, resolveAgent, text, log } = deps
  const retries = Number.isInteger(deps.retries) && deps.retries >= 0 ? deps.retries : 3
  const backoff = Array.isArray(deps.backoffMs) && deps.backoffMs.length > 0 ? deps.backoffMs : [500, 1000, 2000]
  const verifyMs = Number.isFinite(deps.verifyMs) ? deps.verifyMs : 2500
  const tailMs = Number.isFinite(deps.tailMs) ? Math.max(0, deps.tailMs) : 0
  let lastError
  let live = agent
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    // 每次都重新解析：`/compact` 会走 `SessionStartSource === 'compact'` 的生命周期，
    // 手里这个对象可能已经不是 registry 里的那一个了。
    if (typeof resolveAgent === 'function') {
      try {
        const resolved = resolveAgent()
        if (resolved !== undefined && resolved !== null) live = resolved
      } catch {
        // 解析失败就继续用手里这个
      }
    }
    const sessionId = typeof deps.sessionId === 'string' && deps.sessionId.length > 0
      ? deps.sessionId
      : (live !== null && live !== undefined && live.session !== undefined
        && typeof live.session.id === 'string' && live.session.id.length > 0 ? live.session.id : undefined)
    const { message, messageId } = buildWakeMessage(text)
    // 投递时 agent 是否已经在一个回合里：这决定了 `next-turn` 消息能不能在验证窗口内被领走。
    const busyAtDelivery = statusOfSafe(() => live.status) === 'running'
    const getStatus = () => live.status
    // 监听器必须在投递**之前**挂好：事件可能在 `followup` 里同步发出。
    const watch = startWakeWatch({
      events: deps.events,
      sessionId,
      messageId,
      timeoutMs: verifyMs,
      tailMs: busyAtDelivery ? tailMs : 0,
      busyAtDelivery,
      getStatus,
    })
    const outcome = deliverWake(live, message)
    if (outcome.delivered) {
      let verdict = await watch.result
      if (verdict.verified === undefined) {
        // 看不到会话事件的宿主（没有事件总线）只能用旧证据：投递后 agent 是否跑起来。
        // 它比"进历史"弱得多（坑 14 那次 running=true 却是死的），所以只当参考值。
        const running = await observeRunning(live, verifyMs)
        verdict = running === undefined
          ? { verified: undefined, stage: 'unwatchable', elapsedMs: 0 }
          : { verified: running, stage: running ? 'running' : 'no-status', elapsedMs: 0 }
      }
      const stage = verdict.stage
      if (typeof log === 'function') {
        if (verdict.deferred === true) {
          log(`wake queued (attempt ${attempt + 1}/${retries + 1}, stage=${stage}, agent busy, `
            + `will be claimed when the next turn starts, ${verdict.elapsedMs}ms)`)
        } else {
          log(`wake delivered (attempt ${attempt + 1}/${retries + 1}, stage=${stage}, `
            + `verified=${String(verdict.verified)}${verdict.elapsedMs > 0 ? `, ${verdict.elapsedMs}ms` : ''})`)
        }
      }
      // 长尾结论异步落日志：排队中的唤醒到底有没有到，只有回合真的开头才知道。
      let confirmed
      if (verdict.deferred === true && watch.confirm !== undefined) {
        confirmed = watch.confirm.then((late) => {
          if (typeof log === 'function') {
            if (late.verified === true) {
              log(`wake confirmed late (stage=${late.stage}, ${late.elapsedMs}ms after delivery)`)
            } else if (late.parked === true) {
              log(`wake still parked after ${late.elapsedMs}ms (stage=${late.stage}); it never reached history`)
            }
          }
          return late
        })
      }
      return {
        delivered: true,
        verified: verdict.verified,
        stage,
        elapsedMs: verdict.elapsedMs,
        deferred: verdict.deferred === true,
        confirm: confirmed,
        messageId,
        error: outcome.error,
        agent: live,
      }
    }
    watch.stop()
    lastError = outcome.error
    if (typeof log === 'function') log(`wake attempt ${attempt + 1}/${retries + 1} failed: ${lastError}`)
    if (attempt < retries) await delay(backoff[Math.min(attempt, backoff.length - 1)])
  }
  return { delivered: false, verified: false, stage: 'none', error: lastError, agent: live }
}

/**
 * 把"没进历史"翻译成给人看的一句话（写进 `state.json` 的 `wakeFailure.reason`）。
 * @param result - `wakeAgentReliably` 的返回值（或长尾终局 verdict）。
 * @returns 一到两句中文解释。
 */
export function describeWakeFailure(result) {
  if (result === null || result === undefined) return '未知原因'
  if (result.delivered === false) return `唤醒投递失败：${result.error ?? '未知原因'}`
  if (result.parked === true) {
    return `唤醒消息进了收件箱，但 ${result.elapsedMs ?? 0}ms 内没有任何回合把它领走`
      + '（agent 一直没开新回合，或领走时被会话格式校验拒收）；它可能仍卡在收件箱里'
  }
  if (result.stage === 'inserted' || result.stage === 'claimed' || result.stage === 'none') {
    const what = result.stage === 'claimed'
      ? '唤醒消息被回合领取了，但没有进入会话历史'
      : '唤醒消息进了收件箱，但没有进入会话历史'
    return `${what}（${result.elapsedMs ?? 0}ms 内，当时 agent 已空闲，多半被会话格式校验拒收）`
      + '；它可能仍卡在收件箱里，下一回合或重启后需要留意'
  }
  return `唤醒消息投递后 ${result.elapsedMs ?? 0}ms 内没有进入会话历史`
}


/**
 * 压缩结束后的标准动作：写日志 + 唤醒（带重试与验证）。
 * @param deps - `{ agent, log, settings, view, resolveAgent, events, sessionId }`。
 * @returns `{ delivered, verified, stage?, elapsedMs?, messageId?, error?, skipped? }`。
 */
export async function wakeAfterCompaction(deps) {
  const { agent, log, settings, view } = deps
  if (settings.wake === false) {
    if (typeof log === 'function') log('wake disabled by config')
    return { delivered: false, verified: false, skipped: 'disabled' }
  }
  if (view.ok !== true && settings.wakeOnFailure === false) {
    if (typeof log === 'function') log('compaction failed and wakeOnFailure=false; not waking')
    return { delivered: false, verified: false, skipped: 'failed-compaction' }
  }
  const text = buildWakeText(view)
  const result = await wakeAgentReliably({
    agent,
    resolveAgent: deps.resolveAgent,
    events: deps.events,
    sessionId: deps.sessionId,
    text,
    log,
    retries: settings.wakeRetries,
    backoffMs: settings.wakeBackoffMs,
    verifyMs: settings.wakeVerifyMs,
    tailMs: settings.wakeTailMs,
  })
  if (typeof log === 'function' && !result.delivered) log(`wake failed permanently: ${result.error}`)
  if (typeof log === 'function' && result.delivered && result.verified === false && result.deferred !== true) {
    log(`wake NOT confirmed: ${describeWakeFailure(result)}`)
  }
  return result
}
