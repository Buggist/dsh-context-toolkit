# dsh-context-toolkit — 上下文管理组合包

## 先说人话

和 AI 做长任务，几乎一定会撞上两个又贵又难受的问题：

1. **越做越贵。** 它每一轮都要把前面说过的话、读过的文件重新读一遍；聊得越长，每一轮都越贵。
2. **越做越笨。** 上下文涨到一定程度，它开始忘事、答偏、把你早先定下的要求丢掉——写出来的东西也跟着变差。

这两个问题同源：**DSH 默认要等到上下文非常满才自动整理**（0.2.x 的 1M 窗口约 67 万 token；
0.4.x 又把这条线调到了约 90 万），而主流模型在 30 万左右就开始明显变笨了。也就是说，最贵、最笨的那几十万 token，
正好落在"已经在降智"的区间里。

别的工具的做法是"到线即强制整理"，代价是常常在任务做到一半时把 AI 打断。
这个插件的做法是：**让它自己看得见还剩多少余地，然后在一个段落做完的时候自己动手整理**；
进了危险区后，只要用户发来的是新任务（上一段任务已闭环），就**先压缩、再处理新任务**——
不把用户输入当作拖延压缩的理由。整理之前先写下要点；被整理掉的原文分层存好，事后还能翻回来查。

一句话：**同样的钱，换更好的活；不在它变笨之后才开始收拾。**

---

## 它是什么

把两个插件打成一个 tgz 分发，一次安装同时拿到「看得见」和「压得动」：

| 子插件 | 工具 | 干什么 |
|---|---|---|
| `dsh-tool-compact` | `compact_context` | agent 自主压缩：选段 → 折叠 → 叠区原文存档（raw + 骨架誊本 + 层目录）→ 压缩前写记忆 → 压缩后唤醒并验证投递 |
| `dsh-tool-usage` | `context_usage` | 上下文水位：三段线、最占地方的节点、距离自动压缩线还有多远、以及"线为什么画在这儿" |

两个子插件各自是一条 Loader 行，所以在【插件】页里**各有一个开关**，可以单独关掉。

## 安装

**前置（强烈建议）**：先装 [`dsh-ui-theme-azure`](https://github.com/Buggist/dsh-ui-theme-azure)。
它的 `plugin-drop` 组件让「把 tgz 拖进 DSH」这一步自动完成登记 + 依赖安装——下面的方式 A
就依赖它。没装也能用，直接走方式 B。

**方式 A（拖拽，最省事）**：把 `dsh-context-toolkit-<版本>.tgz` 拖进 DSH 的「添加插件」对话框，
点安装，然后**重启 DSH**。

> 这一步不是 DSH 的原生能力：DSH 本身对"拖进来的 tgz"不做任何事。
> 是 azure 主题包的 `plugin-drop` 组件接管了「识别包 → 写 profile manifest → 跑 pnpm → 提示重启」。
> 所以在没装 azure 的机器上，拖拽会**静默无反应**——那时请用方式 B。

**方式 B（脚本，一键，不依赖别的插件）**：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

脚本做五件事：找 `DSH_HOME` 和 profile → 备份 `package.json` / `pnpm-lock.yaml` →
用 node 把组合包登记进 profile（顺手清掉旧的单装 `dsh-tool-compact` / `dsh-tool-usage`）→
在 profile 里跑 `pnpm install` → 提示重启。

参数：`-ProfileName headless`（默认 desktop）、`-Tarball <路径>`、`-Uninstall`、`-SkipInstall`。

> 为什么要清旧的单装条目：两个子插件以前是分别装的，现在它们在组合包里。
> 同一个包名如果既被 profile 直接依赖、又被组合包依赖，`node_modules` 会出现两份，
> Loader 会把同一个工具注册两次。

## 兼容性

面向 **DSH 0.2.x（0.2.0-rc.2 起）与 0.4.x（0.4.0-rc.1 起）**：
`engines.dsh: ">=0.2.0-rc.2 <0.3.0-0 || >=0.4.0-rc.1 <0.5.0-0"`。
（0.2.1-alpha.3 起 DSH 会校验这个范围；`<0.3.0-0` / `<0.5.0-0` 是为了在 DSH 的
`includePrerelease` 语义下也不把 0.3.x / 0.5.x 的预发布算进来。**0.3.x 没验证过，不声明。**）

- **0.4.x**：已实测 0.4.0-rc.2（npm `latest`）的 headless 与 Web profile。
  `ctx.root` 已被 Cordis 移除，改为 `Symbol.for('cordis.root')`；自动压缩线改为
  `floor(min(W×0.9, W−32,768))`（不扣输出预留；1M 窗口从 678,464 变成 900,000），
  插件现在从 compaction 服务的解析后配置里读阈值（含 modelPolicies 的精确路由覆盖）。
  Web 预设隔离下仍走命令桥：`compact_context` 排队 → 回合结束后 `/compact` → 唤醒并核对
  `[cache-resume]` 进入历史；外部手敲 `/compact` 的折叠照常补录进折叠层表。
- **0.2.x**：0.2.0-rc.2 与 0.2.2-rc.5 都已实机验证（隔离环境 headless；0.2.0 上
  `autoThresholdTokens=678,464`（1M 窗口），0.2.2-rc.5 上 1,048,576 窗口同样给出 727,040，
  均与 compaction-basic 的 0.8/65,536 公式一致，命令桥/外部监听在 `ctx.root` 被移除的 Cordis 上也正常加载）。
  0.2.2 起按会话当前的模型选择（`agent.model.current()`）解析窗口与档位，用户在会话中途换模型后
  两个工具会跟着新模型走。
- 两个大版本用到的其余接口（`tools.register`、`tokenMeter.measure`、`compaction.compactRegion`、
  `commands.execute`、`llm.resolveModelInfo`、`systemPrompt.context`、`session/event`、
  `agent/status`、`agent.followup`）签名一致，因此**一份代码两边都跑**，没有按版本分叉。

> 视频与旧文案里的「67 万 / 67.8 万」是 **0.2.x 的自动压缩线口径**；0.4.x 上这条线是 90 万。
> 插件本身显示的 `autoThresholdTokens` 会按运行版本自动取对。

## 装完验证（重启后，在任意会话里）

1. 让 agent 调 `context_usage` → 能报出「上下文 N tokens / 窗口 1,000,000」即生效；
2. 让 agent 调 `compact_context`（`dry_run: true`）→ 返回「预演…真压会在本回合结束后执行 /compact」即生效（只算不压，零风险）。

两个工具的 notes 里都会有一行 `运行版本：dsh-context-toolkit <版本>（compact … / usage …）· 构建于 …`。
**它是"到底重启了没"的唯一运行时证据**——装完 tgz 不重启，磁盘上一切都是新的，只有这一行还停在上一个版本。

## 存档是怎么管的

每次折叠都把被折掉的原文另存一层：`compact-<时间>-<会话>.jsonl`（原文）+ 同名 `.md`（一行一个事件的
骨架，可安全 grep，尾部 `@k` 指回原文第 k 行），并在 `~/.dsh/context-spill/memory/index.md` 末尾的
「折叠层」表里记一行。**折叠不删任何东西**，所以摘要漏掉的结论总能翻回来。

raw 是这套东西里唯一会自己变大的部分（实测 13 天 109 MB），所以会自动瘦身：
**最近 3 层保留明文，更老的压成 `.jsonl.gz`**（实测 4.7 : 1，内容一字不差）。
压缩顺序锁死为「gzip → 解压回比字节 → 一致才删原件」，任何一步失败都保留原文件。
骨架 `.md` 永远不压——它是日常检索的入口。配置：`retainRawLayers`（保留几层，0 = 全压）、`compressOldLayers`。

表里除了插件自己发起的折叠，也记**外部折叠**：用户手敲的 `/compact`、DSH 自己到线时的自动压缩。
它们的原文一样还在日志里，以前只是没人编目，于是表会出现**层号断档**（表里第 3 层其实是真实第 5 层）
和**回查漏层**。现在来源写在「为什么压」列（`外部折叠：/compact`、`外部折叠：DSH 到线自动压缩`），
历史里漏掉的层会在插件第一次见到该会话时补上（那几行标 `（回补）`）。
回补只扫内存里的会话快照、不解压磁盘上的老会话，也只补该会话**自己**的折叠（子会话不复制父会话的档）。
配置：`archiveExternalFolds`、`backfillExternalFolds`。

## 三段水位（`context_usage`）

阈值不是写死的 token 数，而是「先给模型定档，再按档折算」——因为同样 1M 窗口，
不同模型的「腐烂点」能差一倍以上。0.1.4 起自动识别模型，**不需要你填任何数字**：

| 档 | 腐烂点约 | 比例（观察 / 报警） | 1M 窗口下折算成 |
|---|---|---|---|
| `high` | 380K | 0.32 / 0.42 | 320K / 420K |
| `medium`（默认） | 300K | 0.25 / 0.33 | 250K / 330K |
| `low` | 184K | 0.15 / 0.20 | 150K / 200K |

已收录的模型（按模型 id 的子串匹配，大小写不敏感）：

- `high`：`deepseek-v4.1-flash` / `deepseek-v4-flash` / `deepseek-flash`、`glm-5.2`、`kimi-k3` / `kimi-k2`
- `medium`：`deepseek-v4-pro`、`claude-opus-4.6` / `4.8`、`gemini-3.1-pro`、`gpt-5.5`
- `low`：`qwen3.7-max`、`mimo-v2.5-pro`

**认不出的模型一律走 `medium`。** 这是故意的：早压只损失一点上下文，晚压会让模型在腐烂的
上下文里做错事——猜错要往保守方向猜。

两条线仍然是「绝对上限与窗口比例取小」，再钳到 DSH 自动压缩线的 85%，
所以 200K 窗口的 high 档是 64K / 84K，不会出现"报警线比窗口还大"。
（自动压缩线的公式本身随 DSH 版本变：0.2.x 是 `min(W×0.8, W−O−65,536)`，0.4.x 是
`min(W×0.9, W−32,768)`；插件按运行版本自动取对，见上面的「兼容性」。）

| 段 | 区间（1M / high 档） | 注入行（节选） | 本意 |
|---|---|---|---|
| 健康 | < 320K | `ctx ~25% of 1000K · 145K to act-line` | 不用管 |
| 观察 | 320K–420K | `… · watch: 危险区，找闭环点——用户新输入若不属于当前任务（上一任务已闭环），就视为压缩点：先调 compact_context（带 memory，把用户新需求记成下一步第一动作）存档并压缩，再处理新输入；若返回 queued，就结束本轮等唤醒。别等用户提醒，也别先答用户或等下一轮。` | **换新任务即闭环点：先压后答** |
| 报警 | ≥ 420K | `… · past act-line · act: 已过报警线——先调 compact_context（…）存档并压缩，再处理用户输入；用户输入不高于压缩优先级，不得先答用户或等下一轮（用户明确说先别压除外）；返回 queued 就结束本轮等唤醒。` | **立即先压后答** |

`context_usage` 的 notes 里会写明「这次用的是哪一档、为什么、比例是多少」，
不用猜自己处在哪一档。

### 换档 / 精调

在 profile 的 `cordis.patch.yml` 里按行 id 覆盖，改完重启：

```yaml
- id: tool-usage
  config:
    tier: low            # high | medium | low；留空 = 按模型自动识别
```

想精调就直接覆盖数值（`0` 表示不覆盖）：

```yaml
- id: tool-usage
  config:
    absoluteWatch: 200000
    absoluteAct: 260000
    # 也可以只改比例：
    # watchRatio: 0.20
    # actRatio: 0.28
```

### 排障

| 现象 | 原因 | 修法 |
|---|---|---|
| `context_usage` 报「窗口未知，三段水位不可用」 | `llm.resolveModelInfo` 没给出 `contextWindow`（模型未声明，或 provider 没暴露） | 在 `tool-usage` 的 `config` 里写死 `window: 1000000`（可选 `reservedOutput`），重启 |
| 注入行完全不出现 | 同上；或 `inject: false`；或本轮计价还是 0 | 同上；或确认没有关掉注入 |
| 档位显示 `medium（未收录）` | 模型 id 不在表里 | 用 `tier:` 写死，或把该模型的腐烂点补进 `lib/bands.js` 的 `MODEL_TIERS` |
| 折叠层表里没出现「外部折叠」的行 | 那一刻确实没有外部折叠；或 `archiveExternalFolds: false` | 先看诊断日志 `logs\tool-compact-bridge.log`：桌面版在 `~\.dsh\profiles\desktop\logs\`（`DSH_HOME` 没设时按进程工作目录解析，不是 `~\.dsh\logs`）；有 `backfilled N external layer(s)` 就说明回补跑了 |

## 它能做什么 / 不能做什么

**做**（这是两个工具的全部能力，没有隐藏行为）：

- `compact_context`：让 agent **自己决定**什么时候把旧历史折叠成摘要；折叠前可落盘一份记忆笔记；
  折叠的原文另存一份（`~/.dsh/context-spill/`，raw jsonl + 一行一事件的骨架 + 层目录）；
  压缩完成后唤醒 agent 并**核对唤醒是否真的进了会话历史**。
- `context_usage`：报告当前上下文占用、三段水位、最占地方的节点、以及"线为什么画在这儿"。

**不做**（刻意如此，不是没做完）：

- **不会自动压缩**（没有定时器或钩子替 agent 执行）。压缩时机仍由 agent 自己判断；但进入危险区后，
  注入行与说明会明确要求：watch 带用户发来新任务（上一任务已闭环）、或过 act 线时，
  先调 `compact_context` 压缩、再处理新输入，不得先答用户或等下一轮（用户明确说"先别压"除外）。
- **不提供"检索旧会话原文"的工具**。原文在磁盘上、可直接 `read`/`grep`，但没有工具接口——
  有了"事后能翻回去"，agent 就会倾向不再写记忆笔记。
- **不动 DSH 自己的会话日志**（那是 append-only 的，压缩之外不该被改写）。
- **压不动子 agent 的会话**（引擎限制：子会话有自己的上下文，插件拿不到）。
- **不改模型、不改请求**。它只看得见上下文用量，不参与装配。

## 下载与更新

最新 tgz 在 [Releases](https://github.com/Buggist/dsh-context-toolkit/releases) 页，
下载 `dsh-context-toolkit-<版本>.tgz` 后按上面的方式 A / B 安装。

更新就是装新版本 + **重启 DSH**：DSH 不支持热重载插件，装完不重启，跑的还是旧代码。

## 目录结构

```
dsh-context-toolkit/
  package.json          # 根包：普通版本号 + bundledDependencies，dsh.bundle.patch 指向 cordis.patch.yml
  cordis.patch.yml      # 把两个子插件插成两条 Loader 行（tool-compact / tool-usage）
  lib/index.js          # 空 apply（容器包，没有运行时行为）
  packages/             # 两个子插件的源码快照（发布用；开发在各自的仓库里进行）
  dists/                # 内嵌的子插件 tgz（文件名不带版本号）+ VERSIONS.md
  dist/                 # 打好的组合包 tgz
  tools/build.mjs       # 打包脚本：先打两个子包，再打根包
  tools/register.mjs    # 改 profile manifest（node 读写 UTF-8，避开 PS 5.1 的 ANSI 坑）
  install.ps1           # 一键安装 / 卸载
```

## 重新打包

```powershell
node tools\build.mjs     # 子包 → dists/，根包 → dist/
```

`build.mjs` 找子包源目录的顺序：本仓库的 `packages/<名字>/` → 并列的 `..\<名字>\`。
所以仓库克隆下来就能直接打包，不需要另外两份源码。**根包版本号要手动改** `package.json`
（pnpm 对同名同版本的 tgz 不会重装）。

## 卸载

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
```

卸载只移除组合包及其 bundles 行，不碰 `~\.dsh\context-spill\` 里的存档与索引
（那是数据，不是代码；想清就手动删那个目录）。
