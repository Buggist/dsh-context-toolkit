/**
 * 版本信息（`lib/version.js`）的单元测试：`node tests/version.test.mjs` 直接跑。
 *
 * 这个文件与 dsh-tool-usage 里那份是同一个实现的两个副本（组合包按包分发，
 * 子插件之间不能互相 import）。改动请两边一起改。
 *
 * 钉住的是三件事：
 *   1. 组合包里有 build-info.json 时，一行能同时报出组合包与两个子包的版本；
 *   2. 没有 build-info（单独安装 / 开发态）时退回自己的 package.json，并说明"这一行只代表本插件"；
 *   3. 什么都不知道时**返回空串**，绝不编造（版本号说错比不说更糟）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { collectVersions, loadVersions, versionNote } from '../lib/version.js'

let checks = 0
const check = (name, fn) => { fn(); checks += 1; console.log(`ok ${checks} - ${name}`) }

const BUILD = { toolkit: '1.2.0', compact: '0.4.3', usage: '0.1.5', builtAt: '2026-12-05T07:30:00.000Z' }
const OWN = { name: 'dsh-tool-compact', version: '0.4.3' }

check('组合包内：三个包都在，模式是 bundle', () => {
  const v = collectVersions({ buildInfo: BUILD, ownPackage: OWN })
  assert.equal(v.mode, 'bundle')
  assert.deepEqual(v.pairs, [['dsh-context-toolkit', '1.2.0'], ['dsh-tool-compact', '0.4.3'], ['dsh-tool-usage', '0.1.5']])
  assert.equal(v.builtAt, '2026-12-05T07:30:00.000Z')
})

check('单独安装：退回自己的 package.json，模式是 standalone', () => {
  const v = collectVersions({ buildInfo: undefined, ownPackage: OWN })
  assert.equal(v.mode, 'standalone')
  assert.deepEqual(v.pairs, [['dsh-tool-compact', '0.4.3']])
  assert.equal(v.builtAt, '')
})

check('什么都没有：unknown 且不编造', () => {
  const v = collectVersions({})
  assert.equal(v.mode, 'unknown')
  assert.deepEqual(v.pairs, [])
  assert.equal(versionNote(v), '')
})

check('build-info 是坏值（字符串/null/数字/空对象）：当作没有，退回 package.json', () => {
  for (const bad of ['nope', null, 42, {}, []]) {
    const v = collectVersions({ buildInfo: bad, ownPackage: OWN })
    assert.equal(v.mode, 'standalone', `bad=${JSON.stringify(bad)}`)
    assert.deepEqual(v.pairs, [['dsh-tool-compact', '0.4.3']])
  }
})

check('渲染：单独安装要说明这一行只代表本插件', () => {
  const note = versionNote(collectVersions({ ownPackage: OWN }))
  assert.ok(note.includes('dsh-tool-compact 0.4.3'), note)
  assert.ok(note.includes('单独安装'), note)
})

check('loadVersions 在开发态（没有 build-info）也能报出版本', () => {
  const v = loadVersions(import.meta.url)
  const own = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(v.mode, 'standalone')
  assert.deepEqual(v.pairs, [[own.name, own.version]])
})

console.log(`\n${checks} checks passed`)
