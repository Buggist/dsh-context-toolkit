/**
 * 组合包根（host 半）：它自己没有任何运行时行为。
 *
 * 为什么还要有这么个文件：DSH 把一个包当作插件加载时会找 `main`；
 * 根包的真身是 `dsh.bundle.patch`（把两个子插件插成两条 Loader 行），
 * 这里只提供一个空 apply，让包在任何解析路径下都是合法的插件模块。
 *
 * 真正干活的：
 *   · `dsh-tool-compact` → `compact_context`
 *   · `dsh-tool-usage`   → `context_usage`
 */

/** Host 插件主体 —— 空实现。 */
function apply() {}

export { apply };
