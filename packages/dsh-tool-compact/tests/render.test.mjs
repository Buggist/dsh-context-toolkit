/**
 * 工具结果的渲染契约（renderResult / memoryBrief）。
 * `node tests/render.test.mjs` 直接跑，不需要运行时。
 *
 * 钉住 0.4.2 修掉的那类"文案与事实不符"：重复排队时明明还在排队，
 * 摘要却写成"没有压缩：保留尾部已经覆盖全部历史"。
 */
import assert from 'node:assert/strict'

import { MEMORY_BRIEF, memoryBrief, renderResult } from '../lib/index.js'

let checks = 0
const check = (name, fn) => { fn(); checks += 1; console.log(`ok ${checks} - ${name}`) }

const base = {
  mode: 'queued',
  queued: false,
  dryRun: false,
  compacted: false,
  window: 1000000,
  autoThresholdTokens: 678464,
  currentTokens: 500000,
  keepTokens: 0,
  foldedNodes: 0,
  foldedTokens: 0,
  keptNodes: 0,
  keptTokens: 0,
  estimatedAfterTokens: 3500,
  afterTokens: 0,
  spillPath: '',
  skeletonPath: '',
  spillDirHint: '',
  memoryPath: '',
  wake: false,
  notes: [],
}

const textOf = (value) => renderResult({}, value)[0].text

check('queued=true 时摘要说"已排队"，不说"没有压缩"', () => {
  const text = textOf({ ...base, queued: true, foldedNodes: 196, foldedTokens: 95165 })
  assert.match(text, /^已排队/)
  assert.ok(!text.includes('没有压缩'), text)
})

check('真正什么也没做（queued/dryRun/compacted 全 false）才说"没有压缩"', () => {
  const text = textOf({ ...base })
  assert.match(text, /没有压缩/)
})

check('有骨架时给骨架路径与 @k 语义', () => {
  const text = textOf({ ...base, compacted: true, currentTokens: 500000, afterTokens: 4000, spillPath: 'C:/x/a.jsonl', skeletonPath: 'C:/x/a.md' })
  assert.match(text, /C:\/x\/a\.md/)
  assert.match(text, /@k/)
})

check('memoryBrief：spill 关闭时不再宣称"每层另有骨架誊本"', () => {
  const off = memoryBrief({ memoryDir: '', spillDir: '', spill: false })
  assert.ok(!off.includes('骨架誊本'), off)
  assert.match(off, /append-only/)
  const on = memoryBrief({ memoryDir: '', spillDir: '', spill: true })
  assert.match(on, /骨架誊本/)
  assert.match(MEMORY_BRIEF, /骨架誊本/, '默认配置开着 spill，默认文案应含骨架')
})

console.log(`\n${checks} checks passed`)
