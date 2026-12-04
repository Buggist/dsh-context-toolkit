/**
 * 「现在跑的是哪一版」——运行时唯一能证明"重启后到底加载了哪个包"的东西。
 *
 * 为什么需要它：插件是拖 tgz 装的，装完必须重启 DSH 才生效。手上拿着 1.2.0 的包、
 * 跑着的可能还是 1.1.0，而版本号在磁盘上（package.json / 文件名）看起来完全正常。
 * 只有运行时自报，才能区分「声明版本」和「生效版本」。
 *
 * 三种来源，从强到弱：
 *   1. `lib/build-info.json` —— 组合包打包时由 tools/build.mjs 写进来的，含组合包版本与构建时间；
 *   2. 自己的 `package.json` —— 单独安装、或开发态直接跑；
 *   3. 两者都没有 —— 不输出这一行（宁可不说，也不说错）。
 *
 * @module dsh-tool-usage/version
 */

import { readFileSync } from 'node:fs'

/** 读一个 JSON 文件，读不到/不是 JSON 都返回 undefined（版本信息永远不该让工具挂掉）。 */
export function readJson(url) {
  try {
    return JSON.parse(readFileSync(url, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return undefined
  }
}

const text = value => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : '')
const isObject = value => value !== null && typeof value === 'object'

/**
 * 从两份 JSON 里归纳出版本事实（纯函数，方便单测）。
 * @param input - `{ buildInfo, ownPackage }`，任一可为 undefined。
 * @returns `{ pairs, builtAt, mode }`；`pairs` 是 `[包名, 版本]` 数组，第一个是主体。
 */
export function collectVersions({ buildInfo, ownPackage }) {
  const build = isObject(buildInfo) ? buildInfo : undefined
  const own = isObject(ownPackage) ? ownPackage : undefined
  const pairs = []
  if (build !== undefined) {
    if (text(build.toolkit)) pairs.push(['dsh-context-toolkit', text(build.toolkit)])
    if (text(build.compact)) pairs.push(['dsh-tool-compact', text(build.compact)])
    if (text(build.usage)) pairs.push(['dsh-tool-usage', text(build.usage)])
  }
  const fromBundle = pairs.length > 0
  if (!fromBundle) {
    const name = text(own && own.name)
    const version = text(own && own.version)
    if (name && version) pairs.push([name, version])
  }
  const mode = fromBundle ? 'bundle' : pairs.length > 0 ? 'standalone' : 'unknown'
  return { pairs, builtAt: text(build && build.builtAt), mode }
}

/** `dsh-tool-compact` → `compact`：组合包那一行已经说了主体是谁，子包不必重复前缀。 */
function shortName(name) {
  return name.replace(/^dsh-(tool-)?/, '')
}

/**
 * 渲染成一行说明；没有任何版本事实时返回空串。
 * @param view - {@link collectVersions} 的返回值。
 * @returns 一行文本，或空串。
 */
export function versionNote(view) {
  if (!isObject(view) || !Array.isArray(view.pairs) || view.pairs.length === 0) return ''
  const [first, ...rest] = view.pairs
  const list = rest.length === 0
    ? `${first[0]} ${first[1]}`
    : `${first[0]} ${first[1]}（${rest.map(([name, version]) => `${shortName(name)} ${version}`).join(' / ')}）`
  const built = view.builtAt ? ` · 构建于 ${view.builtAt}` : ''
  const hint = view.mode === 'standalone' ? ' · 单独安装（未走组合包），这一行只代表本插件' : ''
  return `运行版本：${list}${built}${hint}`
}

/**
 * 按 `import.meta.url` 读出版本事实（IO 入口）。
 * @param metaUrl - 调用方的 `import.meta.url`（即 `lib/index.js` 的位置）。
 * @returns {@link collectVersions} 的返回值。
 */
export function loadVersions(metaUrl) {
  return collectVersions({
    // 打包器把 build-info.json 放在 lib/ 里（与 index.js 同级），所以先试同级、再试包根，
    // 两种布局都能认——否则"打包时写的位置"和"运行时读的位置"只要差一层，就会永远退回 standalone。
    buildInfo: readJson(new URL('./build-info.json', metaUrl)) ?? readJson(new URL('../build-info.json', metaUrl)),
    ownPackage: readJson(new URL('../package.json', metaUrl)),
  })
}
