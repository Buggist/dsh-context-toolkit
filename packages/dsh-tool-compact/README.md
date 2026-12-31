# dsh-tool-compact

给 DSH 的 agent 一个**自主触发上下文压缩**的接口：工具 `compact_context`。

> 背景：DSH 本体（0.2.x 与 0.4.x 实测；`engines.dsh: ">=0.2.0-rc.2 <0.3.0-0 || >=0.4.0-rc.1 <0.5.0-0"`，0.3.x 未验证不声明）里压缩只能由人 `/compact` 或压力触发。模型没有任何表达
> 「这段探索可以收了」的手段——`DSH-上下文压缩逻辑分析.md` 第 7 节 C4 把这条列为缺失能力。
> 本插件把它补上，且不改 DSH 本体。
>
> **适用范围（先读）**：在 headless / TUI 这类「agent 平面在主机层」的 profile 里完整可用
> （回合内直接压缩）；**桌面/Web profile 里因为预设 realm 隔离取不到压缩后端**，工具会自动改走
> 命令桥（回合结束后执行 `/compact`，完成后唤醒并核对消息进入历史）。原因与 0.4 实测见 §二。
>
> **压缩优先级（0.4.7 起）**：水位线进入危险区后，压缩的优先级不低于用户的新输入。
> `watch` 带（如 1M 窗口的 320K–420K）用户发来不属于当前任务的新输入（上一任务可视为已闭环），
> 或已过 `act` 线时，先调用 `compact_context`（带 `memory`，把用户新需求记成下一步第一动作）
> 存档并压缩，再处理用户输入；不得先答用户或等下一轮（用户明确说"先别压"除外）。
> 桌面/Web 走命令桥时返回 `queued`：结束本轮、等 `[cache-resume]` 唤醒后再处理新需求。

---

## 一、它做什么

模型调用 `compact_context` 时：

1. 用 `ctx.tokenMeter.measure()` 读当前 surface 每个节点的**真实路由价**；
2. 从尾往前挑出「保留最近 N 个 token 原文」的切点，并向前回退到不切断 tool-pair 的位置
   （与 DSH 自动压缩的选段算法逐行等价）；
3. 把切点之前的连续历史整体折叠成一条摘要（`ctx.compaction.compactRegion`）；
4. 把被折叠的原始事件另存成一份 JSONL，路径回给模型；
5. 返回真实数字：折了多少节点/token、压缩前后占用、存档路径。

压缩**在本回合内完成**——模型拿到回执后继续干活，下一次请求就已经变小了。

## 二、安装

### A. 用 tgz 装（标准格式，适合分享给朋友）

发布出来的包是 `dist/dsh-tool-compact-<版本>.tgz`，就是一个标准 npm 包：

1. 打开 DSH 的【插件】页 → 安装组合包 → 选中这个 `.tgz`；
2. **重启 DSH**；
3. 【插件】页出现「自主上下文压缩（compact_context）」一行，模型侧多出 `compact_context` 工具。

手工装（等价，便于脚本化）：

```powershell
cd dsh-tool-compact
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Tarball .\dist\dsh-tool-compact-0.1.1.tgz
```

`-Tarball` 会把依赖写成 `file:<tgz 绝对路径>`（不写则是 `link:<本目录>`），其余流程相同。
也可以自己改 profile 的 `package.json`：加 `"dsh-tool-compact": "file:<tgz 路径>"` 与
`dsh.profile.bundles` 里的一行，再在 profile 目录跑 `pnpm install`。

> 这个包**没有任何 dependencies**，所以不存在「tgz 里 `link:` 依赖装不进去」那类坑；
> 装进去就是一份副本，删掉 tgz 也不影响使用。路径含中文也没问题（实测过）。
> 从 `link:` 换到 tgz（或反过来）不用先卸载——`-Tarball` 会就地改写那一行依赖。

### B. 用本地目录装（开发用，改代码立即生效）

```powershell
cd <本仓库目录>
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

脚本做三件事（全部幂等）：备份 profile 的 `package.json` → 登记 `link:` 依赖并加入
`dsh.profile.bundles` → 在 profile 目录跑一次 `pnpm install` 建符号链接。

装完**重启 DSH**（host 侧插件在启动时解析；只刷新页面不够）。两种装法重启后效果一样：

- 模型侧多出一个 `compact_context` 工具；
- 【插件】页出现一行「自主上下文压缩（compact_context）」，可随时关掉。

卸载：`link:` 装的用 `.\install.ps1 -Uninstall`；tgz 装的在【插件】页卸掉，然后重启。

### ⚠️ 桌面/Web profile 的限制（0.2.0-rc.2 ～ 0.2.2-rc.5，实测结论）

桌面 profile 是 **web 组合**，它把 agent 平面整体挪进了「agent 预设」：

- `dsh-web-app/cordis.patch.yml` 在全局层 `disabled: true` 了 `compaction-basic` /
  `command-compact` / `tool-result-pruner`；
- `presets/cordis.patch.yml` 第 62-74 行把这些挂进**每个会话的 agent 预设**，并且是在
  **`isolate` realm** 里发布。

后果分两层：

1. **注册**：全局行插件若 `inject: ['compaction']`，永远等不到服务 → pending → 工具不注册。
   0.1.2 已修（`inject` 只留 `tools`，工具能正常注册并执行——已在桌面里验证到工具被调用）。
2. **调用**：修完仍取不到 `compaction` —— realm 隔离让 host 平面插件和 `agent.ctx` 都看不见它。
   DSH 内部有 `serviceForAgent(ctx, agent, 'compaction')` 专门跨这道墙
   （注释原话：*Browser RPCs hold the Agent but resolve outside that realm*），但它是包内导出，
   外部插件导入不到（连 `@deepseek-ai/*` 都解析不了）。

所以本插件在 **headless / TUI 这类无预设组合**下完全可用（已实测）；在桌面/Web profile 里
取不到 `compaction` 时改走**命令桥**：`compact_context` 把 `/compact` 排到本回合结束、agent
空闲后执行（`commands.execute(agent, '/compact')`），压缩摘要事件到达时补写存档，完成后唤醒
agent 并核对 [cache-resume] 真的进了历史。0.4.0-rc.2 的 Web profile 已实测通过：
`context_usage` 正常；`compact_context` 返回 `queued`；回合结束后 `/compact` 执行
（17 节点 / 13,213 tokens）；`command/run` + `compaction/summary` + 唤醒消息依次进会话日志；
外部手敲 `/compact` 的折叠也能被补录进折叠层表。给插件页的预设补一行也没用——profile patch 覆盖
`preset-cordis.config.plugins` 是**整表替换**（实测 dump 后只剩被加的那一行），而且预设里
`skill-filesystem` 的 `!!js createRequire(baseUrl)` 依赖挂载时的 `baseUrl`，物化进 profile patch
会改掉它、有弄坏技能目录的风险。**别这么干。**

## 三、工具接口

| 参数 | 类型 | 说明 |
|---|---|---|
| `keep_tokens` | integer，可选 | 保留多少 token 的**原文尾部**。省略时取窗口的 15%（默认 `keepRatio`）。`0` 表示只留当前 step。 |
| `dry_run` | boolean，可选 | 只算不动：返回折叠计划，不调模型、不改历史。到 watch/act 线不是必须先预演。 |
| `reason` | string，可选 | 一句话说明为什么这段可以收，写进存档头部。 |
| `memory` | string，可选 | 折叠**之前**落盘的 Markdown 记忆（目标 / 已定决策 / 未完成项 / 下一步第一动作 / 路径）。压缩前处理新用户输入时，把新需求写进"下一步第一动作"。路径会随结果返回，并在 `[cache-resume]` 里再给一次。 |

返回（工具结果里的中文摘要 + 规范 JSON）：

| 字段 | 含义 |
|---|---|
| `currentTokens` / `afterTokens` | 压缩前 / 后的占用 |
| `foldedNodes` / `foldedTokens` | 折叠掉的节点数与 token 数 |
| `keptNodes` / `keptTokens` | 保留原文的节点数与 token 数 |
| `window` / `autoThresholdTokens` | 模型窗口 / 自动压缩触发线（给模型一个参照） |
| `spillPath` | 折叠区间存档的绝对路径；空串表示没有 |
| `skeletonPath` | 这层**骨架誊本**的路径（一行一个事件、行有上限，可安全 grep）；空串表示没写 |
| `notes` | 值得先读的注意事项（占比过大、尚未到压力线、窗口未知、存档失败等） |

### 折叠层档案：压缩之后原文还能查（0.4.0 起）

折叠只影响"模型看得见什么"，不影响磁盘上有什么——DSH 会话日志是 append-only 的。
但直接 grep 原始存档会出事：实测最长一行 **106,751 字符**，命中一次就往上下文里灌约 2.6 万 token。
所以每层会写三样东西（都在 `<spillDir>`，索引在 `memory/index.md` 末尾）：

| 文件 | 行宽 | 用途 |
|---|---|---|
| `compact-<时间>-<会话>.jsonl` | 不受限 | 原文（按行号取） |
| `compact-<时间>-<会话>.md` | **≤ 246 字符** | 骨架：`seq=` 开头，尾部 `@k` 指向原始第 k 行 |
| `memory/index.md` 的「折叠层」表 | ~200 字符 | 目录：层 · 时间 · 条数 · tokens · seq 范围 · 摘要 · 文件 |

查法（三步，实测 2 ms / 9 ms / 一次 read）：grep 目录找层 → grep 骨架找 `seq=` 与 `@k` → `read` 原始文件 `offset=k limit=1`。
思维过程**不展开**（只标 `[reasoning N 字]`）：草稿里有被推翻的假设，要读请显式取。

#### 老层瘦身：`.jsonl` → `.jsonl.gz`（0.4.3 起）

raw 是这套档案里唯一会自己变大的东西。实测 13 天 24 层、**109 MB**，按这个斜率一年约 3 GB。
所以插件会自动把**最近 3 层之外**的 raw 压成 `.jsonl.gz`：实测 **4.7 : 1**（21.4%），内容一字不差。

- **骨架 `.md` 永远不压**：日常检索走的是它（一行一个事件、可安全 grep），压了反而毁掉唯一好用的入口。
- **只有 raw 压**：它只在按 `@k` 展开某一条时才用到，低频、精确定位，扛得住"先解压再取行"。
- **顺序锁死为「先校验、再删原件」**：gzip 到 `.gz.tmp` → 解压回来与原文件逐字节比对（行数也比）→
  一致才改名为 `.gz` 并删原件。任何一步失败都保留原文件——宁可多占空间，也不能出现"压坏了、原件又没了"。
- 太小的层（< 64 KB）不压；同名 `.gz` 已存在时不动手；索引里永远记逻辑名 `.jsonl`，所以表不会因为压缩而分叉。
- 开销：启动时扫一遍目录（毫秒级）+ 每次压缩完顺手算一次，没有常驻定时器。

配置：`retainRawLayers: 3`（保留几层明文，`0` 表示全压）、`compressOldLayers: false`（整个关掉）。

取老层原文：`gunzip -c compact-….jsonl.gz | sed -n '123p'`；PowerShell 里用
`(New-Object IO.StreamReader((New-Object IO.Compression.GZipStream([IO.File]::OpenRead($f),'Decompress')))).ReadToEnd()`
或直接让 agent 用 `read`（它认得 `.gz` 层的首行；正文按需解压取第 k 行）。

#### 外部折叠也进表（0.4.4 起）

表以前只记**插件自己发起**的折叠（`compact_context`、命令桥排队的 `/compact`）。另外两条路会折掉历史却不经过插件——
用户（或别的插件、脚本）手敲的 `/compact`，以及 DSH 自己到线时的自动压缩。它们的原文同样留在日志里，
只是没人编目，于是表会出现两种病：**层号断档**（表里第 4 层其实是真实第 6 层）和**回查漏层**
（表是唯一入口，没进表的历史等于找不到）。现在这两条路都会补进来，来源写在「为什么压」列：

| 来源 | 「为什么压」列 | 怎么认出来的 |
|---|---|---|
| 用户/脚本执行 `/compact` | `外部折叠：用户或脚本执行 /compact（不经过插件）` | 摘要事件带 `sourceCommandId`，且不在插件登记本里 |
| DSH 到线自动压缩 | `外部折叠：DSH 到线自动压缩` | 摘要事件没有 `sourceCommandId` |
| 历史里漏掉的 | 上面两种 + `（回补）` | 进程第一次见到该会话时扫内存快照补上 |

去重有三道，缺一道就会出现"一次折叠两行"：**登记本**（插件自己压之前登记，补录监听在册就跳过并消费）、
**seq 范围**（同会话同范围只写一行，`appendLayerRow` 层兜底）、**原始文件名**。
所以"实时补录"和"回补"撞车、或重启后重放同一条摘要事件，都不会写出第二份。

边界（免得误会）：回补只补**这个进程真的打开过**的会话——它读 `session.snapshotEvents()`，
不解压磁盘上的老会话文件；而且只补该会话**自己**的折叠，子会话从父会话 fork 来的历史不复制一份
（否则每个子会话都要复制几 MB 的档）。每个会话每轮最多补 8 层，剩下的下一轮继续。

## 四、配置

在 profile 的 `cordis.patch.yml` 里按行 id 覆盖：

```yaml
- id: tool-compact
  config:
    keepRatio: 0.2        # 默认保留窗口的 15%
    minKeepTokens: 16384  # 默认 8192
    spill: true           # 是否存档被折叠的原文
    spillDir: ""          # 默认 $DSH_HOME/context-spill
    archiveExternalFolds: true   # 外部折叠（手敲 /compact、DSH 自动压缩）也写档并进表
    backfillExternalFolds: true  # 首次见到某会话时回补它历史上漏掉的层
```

## 五、设计取舍（为什么是「立即压」）

工具执行时 agent 一定在 turn 中，而 `/compact` 走的 `compactNow()` 内部会
`agent.runMaintenance()`，turn 进行中必然抛 `already has active work`。所以工具无法复用
`/compact` 那条路径。可用的只有：

| 方法 | 可行性 | 取舍 |
|---|---|---|
| `compactRegion(start, end, agent, signal)` | ✅ 要求有未闭合 turn——工具执行时正好满足 | **本插件采用**：区间由自己选，能实现「保留尾部」与 dry_run |
| `compactIfNeeded(agent, 'context-overflow', signal)` | ✅ 同上 | 区间写死为「只留最后一个 tool-pair 组」，等价 `/compact` 的削减量；还会顺带跑 tool-result pruner |
| `compactNow(agent, signal)` | ❌ turn 内不可用 | 只能在空闲时用（`/compact`、或排队到 turn 结束后） |

「排队到 `agent/pre-step` 再压」也成立，但模型拿不到即时回执，而且该 turn 若无下一步就会推迟。
既然 DSH 的压缩事务本身支持在 turn 内落地（下面的验证记录证明了这一点），选立即压更有用。

## 六、安全阀

1. **`dry_run`**：先看计划再决定，零成本零副作用。
2. **折叠区间存档**：默认写到 `$DSH_HOME/context-spill/compact-<时间>-<会话短id>.jsonl`，
   头行是元信息（会话、原因、区间、token 数），之后每行一条被折叠的原始事件。图片块被替换成
   占位符，避免存档膨胀。模型可以用 `read` / `grep` 把摘要丢掉的细节找回来。
3. **不拆 tool-pair**：切点必须落在「已发出但未回答的 tool call」之外，否则向前回退。
4. **不压 system 提示词**：surface 头节点的 `system/message` 永不进阴影区间。

## 七、已知限制

- **摘要仍是有损的**。存档能救回细节，但模型不会自动去读；重要结论最好在调用前写进
  todo / 目标 / 文件，而不是指望摘要。
- **每次压缩都会让下一次请求的 KV cache 从折叠点失效**，费用与首 token 延迟都会涨。工具描述
  要求"没到线别无故反复压，到线了就该压"；但这是行为约束，不是硬限制（没有定时器或钩子替 agent 执行）。
- **极小或极碎的历史可能压不动**：摘要器偶尔会返回空文本（`summarization produced no text
  summary content`）。此时历史未被改动，工具会把原因说清楚，重试或调小 `keep_tokens` 即可。
- **同一会话不能并发压缩**：会拿到 `compaction busy`。工具已声明为独占（`isConcurrencySafe: false`）。
- 子 agent 调用时操作的是**它自己的**会话（`exec.agent` 就是这个 agent），这点是设计使然。

## 八、验证记录（2026-11-23，headless profile）

| 项 | 结果 |
|---|---|
| 插件加载、工具注册、`ctx.tokenMeter`/`ctx.compaction` 可用 | ✅ 模型成功调用 `compact_context` |
| 窗口与触发线解析 | ✅ `window=1,000,000`、`autoThresholdTokens=678,464`（与 compaction-basic 公式一致） |
| 默认保留量下的「无事可做」路径 | ✅ 返回「保留尾部已覆盖整个 surface」 |
| `dry_run` + `keep_tokens=0` | ✅ 折叠 10 节点 / 保留 1 节点 / 预估 3,538 tokens |
| **真压缩（在 tool 调用中间）** | ✅ 折叠 26 节点（约 8,531 tokens），17,323 → **9,821** tokens（下一次请求实测） |
| 日志时序 | ✅ `compaction/start → compaction/summary → user/message(replace) → compaction/end`，之后才是 `tool/result` |
| 压缩后该 step 继续 | ✅ step 2 正常发出请求并完成回合（最关键的验证） |
| 折叠区间存档 | ✅ 138 KB / 27 行 JSONL，头行元信息正确 |
| **最终构建复验** | ✅ 折叠 36 节点（约 13,711 tokens），26,471 → **10,648** tokens；模型随后 `glob` 到存档路径成功 |

**0.4 兼容验证记录（2026-12-30，隔离环境：DSH 0.4.0-rc.2 + 便携 Node 24.24.0 + 独立 `DSH_HOME`）：**

| 项 | 结果 |
|---|---|
| `dsh plugin --profile headless add file:<tgz>`（真实 engines 检查） | ✅ 安装成功（`engines.dsh` 同时覆盖 0.2.x 与 0.4.x） |
| headless 工具注册 + `context_usage` + `compact_context(dry_run)` | ✅ 正常；窗口 1,048,576、报警线 420,000、**自动压缩线 943,718**（0.4 公式，从 compaction 服务解析后的 config 读取） |
| headless 真压缩（`compactRegion`，回合内） | ✅ 折叠 10 节点 / 约 9,022 tokens，32,822 → 25,965；存档 raw + 骨架 + 记忆索引齐全 |
| Web profile 预设隔离下的命令桥 | ✅ `queued`；回合结束后 `/compact` 执行（17 节点 / 13,213 tokens）；`command/run` → `compaction/summary`（`sourceCommandId`）→ `user/message(kind=plugin:dsh-tool-compact)` 唤醒消息进历史，state.json 无 wakeFailure |
| `ctx.root` 兼容（Cordis 4.3 已移除） | ✅ 命令桥监听 `agent/status`、外部折叠监听 `session/event` 都从 `Symbol.for('cordis.root')` 取根；0.4 Web 上手敲 `/compact` 后折叠被补录进表（`外部折叠：用户或脚本执行 /compact`） |
| 0.2.0-rc.2 回归 | ✅ 同一份代码在隔离 0.2 环境 headless 跑通：窗口 1,000,000、autoThreshold 678,464、immediate |
| 0.2.2-rc.5 回归（`ctx.root` 已移除的 Cordis 4.0） | ✅ 窗口 1,048,576、autoThreshold 727,040、加载无报错 |

## 九、排查

| 现象 | 原因 / 处理 |
|---|---|
| **工具没出现在模型侧，重启也没用** | 十有八九是插件 inject 了 `compaction`。桌面/Web profile 在全局禁用了 `compaction-basic`，必须只 inject `tools`、运行时从 `agent.ctx` 取（0.1.2 已修）。核对方法：会话日志里搜 `tool-addition`，没有就是没注册。 |
| 插件页里是 pending 或启动报 `N entries did not activate` | profile 的 `node_modules\dsh-tool-compact` 符号链接没建起来：在 profile 目录重跑 `pnpm install` |
| 工具没出现在模型侧（已重启、已确认不是上一条） | 【插件】页里这一行是否被关掉；`dsh.profile.bundles` 里是否有它 |
| 报「找不到 compaction 服务」 | 该会话挂的 agent 预设里没有压缩后端（`compaction-basic`）；这是 profile 组合问题，不是插件问题 |
| 报 tokenMeter 不可用 | 该 profile 没挂 `@deepseek-ai/dsh-token-meter`（`dsh-base` 默认会挂） |
| 一直返回「没有可安全折叠的历史」 | 默认保留量（窗口 15%）比当前占用还大；显式传 `keep_tokens`（例如 0 或几万） |
| `compaction busy` | 同会话还有一次压缩没结束（含自动压缩），等它完成 |

## 十、打包与发布

```powershell
cd dsh-tool-compact
npm pack --pack-destination dist
# → dist/dsh-tool-compact-0.1.1.tgz
```

包里只有 8 个文件（约 14 KB）：`package.json`、`cordis.patch.yml`、`lib/*.js`（3 个）、
`locale/{zh,en}.json`、`README.md`。`tests/`、`HANDOFF.md`、`install.ps1`、`dist/` 都不进包
（`package.json` 的 `files` 白名单决定）。

三条规矩：

1. **改了内容就升 `version`**。pnpm 可能按「同名同版本」复用缓存，装完还是旧行为；
   没升版本又重装时，先卸掉再装。
2. **包内不要出现 `link:` / 相对 `file:` 依赖**。本项目零依赖，天生安全；将来若要加依赖，
   得是真的发布到 npm 的包，不能用本地相对路径。
3. 打包**不改变**主机上的安装状态：`link:` 装的仍在跟踪源码，tgz 装的是快照副本。

验证一个 tgz 是否可用（不碰桌面 profile）：

```powershell
# 造一个一次性 profile，从 tgz 装，跑一轮
mkdir $HOME\.dsh\profiles\_tgztest
copy $HOME\.dsh\profiles\headless\cordis.yml      $HOME\.dsh\profiles\_tgztest\
copy $HOME\.dsh\profiles\headless\pnpm-workspace.yaml $HOME\.dsh\profiles\_tgztest\
# package.json 里写：dependencies.dsh-tool-compact = file:<tgz 绝对路径>
#                  dsh.profile.bundles = [@deepseek-ai/dsh-base, @deepseek-ai/dsh-headless, dsh-tool-compact]
cd $HOME\.dsh\profiles\_tgztest; pnpm install
dsh --profile _tgztest --json "Call compact_context with dry_run=true."
```

（2026-11-23 实测：这个流程一趟通过，工具在全新 profile 里正常注册并调用。）

## 十一、文件

- `lib/index.js` — 工具定义与执行
- `lib/plan.js` — 选段 / 定价 / tool-pair 平衡（DSH 策略的移植）
- `lib/spill.js` — 折叠区间存档（原始事件）
- `lib/archive.js` — 折叠层档案：骨架誊本 + 索引编目（0.4.0）
- `lib/bridge.js` — 命令桥（桌面 / Web profile 的 `/compact` 排队）
- `lib/external.js` — 外部折叠补录：手敲 `/compact` / DSH 自动压缩也进表（0.4.4）
- `lib/folds.js` — 「这次折叠是我发起的」登记本（区分来源、防重复写档）
- `lib/diag.js` — 诊断日志（命令桥与补录监听共用一份）
- `lib/memory.js` — 压缩前记忆落盘 + 记忆索引
- `lib/wake.js` — 压缩后唤醒与投递验证
- `lib/state.js` — 排队状态持久化
- `tests/*.test.mjs` — 129 项单元测试（`node tests/<name>.test.mjs`）
- `HANDOFF.md` — 架构、源码位置、踩坑与测试方法
- `dist/` — `npm pack` 产出的 tgz（不纳入版本管理）
