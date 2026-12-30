/**
 * 根作用域解析：兼容 DSH 0.2.x（Cordis 4.0.0-rc.12 之前）与 0.4.x（Cordis 4.3）。
 *
 * 变更点（DSH 0.2.2-rc.2 / Cordis 4.0.0-rc.12 起，见官方升级指南
 * `upgrade-guide/v0.2.2-rc.2/cordis-root-and-intercept-metadata`）：
 *   · `ctx.root` 被移除；再读它会抛 `cannot get property "root" without inject`，
 *     所以不能直接写 `ctx.root ? ctx.root : ctx`（0.4 上一读就炸）。
 *   · 根上下文改从全局 symbol 取：`ctx[Symbol.for('cordis.root')]`。
 *
 * 事件必须挂在**根作用域**上：agent 的 scope 与插件 scope 是兄弟分支，
 * 挂在插件 ctx 上收不到别的 agent 的 `agent/status` / `session/event`。
 *
 * @module dsh-tool-compact/root
 */

/** Cordis 根上下文用的全局 symbol（不能从 @deepseek-ai/cordis 导入：外部插件解析不到它）。 */
const ROOT_SYMBOL = Symbol.for('cordis.root')

/**
 * 取根上下文；两种取法都失败时退回传入的 ctx（事件挂在自己身上，至少不会中断加载）。
 * @param ctx - 插件上下文（或任何带事件总线的对象）。
 * @returns 根上下文，或 ctx 本身。
 */
export function rootOf(ctx) {
  if (ctx === null || typeof ctx !== 'object') return ctx
  try {
    const viaSymbol = ctx[ROOT_SYMBOL]
    if (viaSymbol !== undefined && viaSymbol !== null) return viaSymbol
  } catch {
    // 早期 Cordis 可能没有这个 symbol 访问器；继续试老写法。
  }
  try {
    const legacy = ctx.root
    if (legacy !== undefined && legacy !== null) return legacy
  } catch {
    // 0.4：读 ctx.root 会抛错（没有 inject root），这里吞掉并退回 ctx。
  }
  return ctx
}
