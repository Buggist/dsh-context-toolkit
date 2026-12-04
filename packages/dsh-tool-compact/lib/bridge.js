/**
 * 命令桥：桌面 / Web profile 里，agent 拿不到 `compaction` 服务（预设 `isolate` realm），
 * 但 `commands` 服务在主机平面、且按 agent 作用域解析命令 —— 所以可以替 agent 执行 `/compact`。
 *
 * 代价与语义（写死在这里，避免实现时跑偏）：
 *   · `compactNow()` 内部走 `runMaintenance()`，**必须 agent 空闲**。工具执行时 agent 正在跑回合，
 *     所以只能排队：等 `agent/status === 'idle'` 再执行。
 *   · `/compact` 不接受参数，保留量由 compaction-basic 的配置决定（本机实测≈0，几乎全压）。
 *   · 存档可以事后补：`compaction/summary` 事件里带 `shadowedSeqs`，拿到就去写 spill。
 *   · 命令会以 `source: {kind:'user'}` 记一条 `command/run` 审计 —— 这是 DSH 的既有行为。
 *
 * @module dsh-tool-compact/bridge
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { writeArchive } from './archive.js'
import { indexPath, resolveMemoryDir } from './memory.js'
import { resolveSpillDir } from './spill.js'
import { addEntry, clearWakeFailure, parkEntry, recordWakeFailure, removeEntry } from './state.js'
import { describeWakeFailure, wakeAfterCompaction } from './wake.js'

/** 默认等待超时：10 分钟没等到空闲就放弃。 */
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000

/** 空闲后立刻执行：`agent/status=idle` 本身就在回合收尾之后。 */
const SETTLE_DELAY_MS = 0

/** 遇到 busy 时的重试间隔与次数由配置决定。 */
const RETRY_DELAY_MS = 1200

/** 把任意异常折成一行文本。 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 简单延时。 */
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 判断一次 `/compact` 的结果是不是"稍后再试"。 */
function isRetryable(result) {
  if (result === undefined) return false
  if (result.kind !== 'error') return false
  const text = String(result.text || '')
  return /active compaction|not idle|busy/i.test(text)
}

/**
 * 建立一个命令桥实例。
 * @param ctx - 插件上下文（主机平面）。
 * @param settings - 规整后的配置。
 * @returns `{ queue, pending, dispose }`。
 */
export function createBridge(ctx, settings) {
  /** agent → 排队状态。同一 agent 同时只允许一个。 */
  const pending = new Map()

  /** 插件数据目录：状态文件与折叠区存档放在一起，与 cwd 无关。 */
  const dataDir = resolveSpillDir(settings.spillDir)

  /**
   * 重新解析活体 agent：`/compact` 走的是 `SessionStartSource === 'compact'` 的生命周期，
   * 排队时抓到的那只可能已经不是 registry 里的那只了。
   * @param id - agent id（与 session id 相同）。
   * @returns 活体 agent，或 undefined。
   */
  function resolveLiveAgent(id) {
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      if (agents !== undefined && agents !== null && typeof agents.get === 'function') {
        const found = agents.get(id)
        if (found !== undefined && found !== null) return found
      }
    } catch {
      // 服务不可用时退回调用方手里的引用
    }
    return undefined
  }

  /**
   * 事件必须挂在**根作用域**上：agent 的 scope 与插件 scope 是兄弟分支，
   * 挂在插件 ctx 上收不到别的 agent 的 `agent/status` / `session/event`。
   * DSH 自己的测试也是这么挂的（`ctx.root.on('agent/status', …)`）。
   */
  const events = (ctx !== null && typeof ctx === 'object' && ctx.root) ? ctx.root : ctx

  /** 诊断日志落盘（ctx.logger 在桌面里看不到，只能自己写文件）。 */
  function logFile() {
    const home = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0
      ? process.env.DSH_HOME.trim()
      : '.'
    return join(home, 'logs', 'tool-compact-bridge.log')
  }

  /** 写日志：同时给 logger 和文件；任一失败都不影响主流程。 */
  function log(message) {
    try {
      if (ctx.logger && typeof ctx.logger.info === 'function') ctx.logger.info(`tool-compact bridge: ${message}`)
    } catch {
      // 忽略
    }
    try {
      const path = logFile()
      mkdirSync(join(path, '..'), { recursive: true })
      appendFileSync(path, `${new Date().toISOString()} ${message}\n`, 'utf8')
    } catch {
      // 忽略
    }
  }

  /**
   * 排队一次 `/compact`。
   * @param agent - 调用方 agent。
   * @param options - `{ reason, spillDir, spill, session, memoryPath }`。
   * @returns `{ accepted: boolean, duplicate?: boolean }`。
   */
  function queue(agent, options) {
    if (pending.has(agent)) return { accepted: false, duplicate: true }

    const sessionId = String((options.session && options.session.id) ?? '')
    const state = {
      running: false,
      disposed: false,
      sessionId,
      spillPath: '',
      skeletonPath: '',
      foldedNodes: 0,
      foldedTokens: 0,
      /** `{ ok, text }`，`/compact` 的结局；没跑到就是 undefined。 */
      outcome: undefined,
    }
    // 先落盘再开定时器：进程在"排队之后、执行之前"死掉时，下次启动能看见这条 orphan。
    if (!addEntry(dataDir, { sessionId, reason: options.reason, memoryPath: options.memoryPath })) {
      log(`could not persist queue entry for ${sessionId.slice(-8)}（state.json 不可写，重启后无法提醒）`)
    }
    // 同一会话再次排队，说明上一次的唤醒失败标记已经不再是最新事实。
    clearWakeFailure(dataDir, sessionId)
    const controller = new AbortController()
    const disposers = []
    let timeoutTimer = null

    const cleanup = () => {
      if (state.disposed) return
      state.disposed = true
      if (timeoutTimer !== null) clearTimeout(timeoutTimer)
      for (const dispose of disposers) {
        try { dispose() } catch { /* 已失效 */ }
      }
      pending.delete(agent)
    }

    // 压缩摘要出现时补写存档：命令桥拿不到 tool 的返回值，只能事后落盘。
    disposers.push(events.on('session/event', (session, event) => {
      if (session !== options.session) return
      if (event.type !== 'compaction/summary') return
      const data = event.data || {}
      const seqs = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs : []
      state.foldedNodes = seqs.length
      state.foldedTokens = typeof data.shadowedTokenCount === 'number' ? Math.round(data.shadowedTokenCount) : 0
      if (seqs.length === 0 || !options.spill) return
      try {
        const spilled = writeArchive({
          dir: options.spillDir,
          session: options.session,
          seqs,
          meta: {
            createdAt: new Date().toISOString(),
            reason: options.reason,
            shadowedTokens: data.shadowedTokenCount,
            start: data.shadowedRange && data.shadowedRange.start,
            end: data.shadowedRange && data.shadowedRange.end,
          },
          indexPath: indexPath(resolveMemoryDir(settings.memoryDir, options.spillDir)),
        })
        state.spillPath = spilled.rawPath
        state.skeletonPath = spilled.skeletonPath
        log(`spilled ${seqs.length} events -> ${spilled.rawPath}${spilled.skeletonPath ? ` (+skeleton)` : ''}${spilled.missing > 0 ? ` (${spilled.missing} missing)` : ''}`)
      } catch (error) {
        log(`spill failed: ${messageOf(error)}`)
      }
    }))

    /** 真正执行 `/compact`，必要时重试。每条退出路径都要留下 outcome。 */
    const attempt = async () => {
      const commands = typeof ctx.get === 'function' ? ctx.get('commands') : undefined
      if (commands === undefined || typeof commands.execute !== 'function') {
        state.outcome = { ok: false, text: 'commands 服务不可用，无法执行 /compact' }
        log('commands service unavailable; giving up')
        return
      }
      const retries = Math.max(0, Math.min(5, settings.bridgeRetries))
      for (let attemptIndex = 0; attemptIndex <= retries; attemptIndex += 1) {
        if (state.disposed) return
        let execution
        try {
          execution = await commands.execute(agent, '/compact', [], controller.signal)
        } catch (error) {
          state.outcome = { ok: false, text: messageOf(error) }
          log(`execute threw: ${messageOf(error)}`)
          return
        }
        if (execution === undefined) {
          state.outcome = { ok: false, text: '/compact 没有解析到（该 agent 没有注册这条命令）' }
          log('/compact did not resolve; the command is not registered for this agent')
          return
        }
        const result = execution.result
        if (isRetryable(result) && attemptIndex < retries) {
          log(`compact busy (${result.text}); retry ${attemptIndex + 1}/${retries}`)
          await delay(RETRY_DELAY_MS)
          continue
        }
        if (result.kind === 'error') {
          state.outcome = { ok: false, text: String(result.text || '') }
          log(`compact failed: ${result.text}`)
        } else {
          state.outcome = { ok: true, text: String(result.text || '') }
          log(`compact done: ${result.text}${state.spillPath ? ` -> ${state.spillPath}` : ''}`)
        }
        return
      }
    }

    /**
     * 压缩结束后把 agent 叫醒。
     * 唤醒消息会排在压缩检查点之后（`agent.followup` 在维护任务里是锁存重放的），
     * 所以它既不会被折进摘要，也一定带着记忆存档的绝对路径。
     */
    const maybeWake = async () => {
      if (settings.wake === false) {
        log('wake disabled by config')
        return
      }
      const wakeDelay = Number.isFinite(settings.wakeDelayMs) && settings.wakeDelayMs > 0
        ? settings.wakeDelayMs
        : 0
      if (wakeDelay > 0) await delay(wakeDelay)
      const outcome = state.outcome
      const memoryPath = typeof options.memoryPath === 'string' ? options.memoryPath : ''
      const result = await wakeAfterCompaction({
        agent,
        log,
        settings,
        resolveAgent: () => resolveLiveAgent(agent.id),
        events,
        sessionId,
        view: {
          ok: outcome !== undefined && outcome.ok === true,
          summary: outcome !== undefined ? outcome.text : '压缩没有执行',
          memoryPath,
          spillPath: state.spillPath,
          skeletonPath: state.skeletonPath,
          foldedNodes: state.foldedNodes,
          foldedTokens: state.foldedTokens,
          afterTokens: 0,
          reason: options.reason,
        },
      })
      if (result.skipped !== undefined) return
      // 「投递成功」不等于「被会话接受」：只有会话日志里出现 id 相同的 `user/message`
      // 才算真的叫醒了 agent（见 lib/wake.js 的 startWakeWatch）。
      if (result.delivered && result.verified !== false) {
        clearWakeFailure(dataDir, sessionId)
        return
      }
      // 排队中（投递时 agent 已经在回合里）：消息会在这个回合收尾后的下一个回合开头被领走，
      // 这是 `next-turn` 投递的设计行为，**不是失败**，不能写 wakeFailure 去吓 agent。
      // 长尾 watcher 会在它真的进历史时写 `wake confirmed late`；一直没进才落成 parked 的失败记录。
      if (result.delivered && result.deferred === true) {
        if (result.confirm !== undefined && typeof result.confirm.then === 'function') {
          void result.confirm.then((late) => {
            if (late !== null && late !== undefined && late.verified === true) {
              clearWakeFailure(dataDir, sessionId)
              return
            }
            recordWakeFailure(dataDir, {
              sessionId,
              reason: describeWakeFailure(late),
              memoryPath,
            })
          })
        }
        return
      }
      // 投递不出去、或投出去了但没进历史：把事实留下来，
      // 下一次请求的运行时上下文会告诉 agent「你没被自动叫醒」。
      const reason = result.delivered
        ? describeWakeFailure(result)
        : (result.error ?? 'unknown')
      recordWakeFailure(dataDir, { sessionId, reason, memoryPath })
    }

    // 等 agent 空闲：这正是 compactNow/runMaintenance 允许执行的时刻。
    disposers.push(events.on('agent/status', (payload) => {
      const subject = payload && payload.agent
      const status = payload && payload.status
      if (subject !== agent || status !== 'idle') return
      if (state.running || state.disposed) return
      state.running = true
      log(`agent idle (${String(subject.id ?? '').slice(-8)}); executing /compact`)
      void (async () => {
        try {
          await delay(SETTLE_DELAY_MS)
          try {
            await attempt()
          } catch (error) {
            state.outcome = { ok: false, text: messageOf(error) }
            log(`attempt threw: ${messageOf(error)}`)
          }
          await maybeWake()
        } finally {
          // 没跑到 `/compact` 就把这条排队项转成 orphan，供下次启动提醒；跑到了就清掉。
          if (state.outcome === undefined) parkEntry(dataDir, sessionId, 'compaction did not run')
          else removeEntry(dataDir, sessionId)
          cleanup()
        }
      })()
    }))

    const timeoutMs = settings.bridgeTimeoutMs > 0 ? settings.bridgeTimeoutMs : DEFAULT_TIMEOUT_MS
    timeoutTimer = setTimeout(() => {
      if (!state.running) {
        log('timed out waiting for the agent to become idle')
        parkEntry(dataDir, sessionId, 'timed out waiting for the agent to become idle')
        cleanup()
      }
    }, timeoutMs)

    pending.set(agent, state)
    log(`queued /compact for ${String(agent.id ?? '').slice(-8)}`)
    return { accepted: true }
  }

  return {
    queue,
    pending: () => pending.size,
    dispose: () => {
      for (const state of pending.values()) {
        // 插件被卸载时排队项也不会执行，同样留成 orphan。
        parkEntry(dataDir, state.sessionId, 'plugin disposed before the queued compaction ran')
        state.disposed = true
      }
      pending.clear()
    },
  }
}
