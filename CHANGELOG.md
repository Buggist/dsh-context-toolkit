# Changelog

版本号是**组合包**的版本号；括号里是内嵌的两个子插件版本。
升级方式都一样：装新 tgz → **重启 DSH**（DSH 不支持热重载插件）。

## 1.5.1 — 2026-12-31（compact 0.4.7 / usage 0.1.8）

### 修复

- **到线后不再被"先答用户"拖延**。实测现象：界面已显示上下文 46%、高于 42% 报警线，agent 却把
  当轮用户输入排在压缩前面，没调 `compact_context`（不是信息传递故障——注入行与 `context_usage`
  都看得到水位，UI 46% 与注入行 45% 只差 5% 量化台阶）。现在把**「压缩的优先级不低于用户的新输入」**
  （用户明确说"先别压"除外）写进三处同向文案：
  - **每轮水位注入行**（usage）：进入 `watch` 危险区后，只要用户的新输入不属于当前任务
    （上一任务可视为已闭环），这一刻就视为最合适的压缩点——先调 `compact_context`
    （带 `memory`，把用户新需求记成下一步第一动作）存档并压缩，再处理新输入
    （返回 `queued` 时结束本轮等唤醒）；`act` 带则立即先压后答，不得先答用户或等下一轮。
  - **`[memory]` 每轮说明**（compact）与 `compact_context` / `context_usage` 的工具描述：
    删掉「别拿它当省事手段」「别投机调用」「不确定先 `dry_run`」「优先裁剪而不是压缩」等反向劝退，
    改为「没到线别无故反复压；到线了就该压，代价不是拖延理由」。
  - **watch/act 的 `context_usage` notes 与命令桥提示**同步改写。
- **仍然不自动压缩**（没有定时器或钩子替 agent 执行）：什么时机压仍由 agent 自己判断；
  变化只在于到了危险区有明确的"先压后答"流程要求。是否生效靠后续实战观察。

### 测试

- 单测更新并新增断言：compact **129** 项 / usage **61** 项，共 **190** 项全过。
  `bands.test.mjs` 钉住 watch/act 注入行点名 `compact_context`、先压后答、用户输入不高于压缩优先级、
  用户明确指示例外；`render.test.mjs` / `notes.test.mjs` 钉住 `memoryBrief` 与两个工具描述不再反向劝退。

## 1.5.0 — 2026-12-30（compact 0.4.6 / usage 0.1.7）

### 兼容

- **支持 DSH 0.4.x（实测 0.4.0-rc.2，npm `latest`）**，同时保留 0.2.x 兼容（0.2.0-rc.2 与 0.2.2-rc.5
  都已在隔离环境实机验证）。三个包的 `engines.dsh` 统一改为
  `">=0.2.0-rc.2 <0.3.0-0 || >=0.4.0-rc.1 <0.5.0-0"`。0.2.1-alpha.3 起 DSH 会校验它，旧范围
  `<0.3.0` 在 0.4 上会被拒装（`incompatible-version`）；`-0` 后缀是为了在 DSH 的 `includePrerelease`
  语义下也不把 0.3.x / 0.5.x 的预发布算进来。**0.3.x 没验证过，不声明。**
- **`ctx.root` 被 Cordis 移除**（0.2.2-rc.2 / Cordis 4.0.0-rc.12 起，0.4 读到会抛错）：新增
  `rootOf(ctx)`，依次尝试 `ctx[Symbol.for('cordis.root')]` → `ctx.root`（try 包住）→ ctx 本身；
  命令桥（`agent/status`）与外部折叠监听（`session/event`）都改用它。
- **自动压缩线公式随版本变**：0.2.x 是 `floor(min(W×0.8, W−O−65,536))`，0.4.x 是
  `floor(min(W×0.9, W−32,768))`（不扣输出预留；1M 窗口 678,464 → 900,000，默认 DeepSeek 路由
  1,048,576 窗口 → 943,718）。两个插件现在优先从 `compaction` 服务解析后的配置读
  `thresholdRatio/headroomTokens`（含 `modelPolicies` 的 provider/model 精确覆盖，并尊重 `auto:false`），
  按字段形状区分 0.2/0.4 配置；桌面/Web 预设里取不到服务时用 `profileContext.runtimeVersion` 判版本；
  都拿不到才按 0.2 公式兜底。
- 其余接口在 0.4 源码核对仍兼容：`tools.register`、`tokenMeter.measure`、`compaction.compactRegion`、
  `commands.execute`、`llm.resolveModelInfo`、`systemPrompt.context`、`agent.followup`，事件
  `agent/status` / `session/event` / `compaction/summary`。0.4 默认 `retainTail:false` 不影响本插件
  （只折选定区间，尾部仍按自己的 `keep_tokens` 保留）。

### 测试

- 新增 `compat.test.mjs`（compact 12 例 / usage 8 例）：根 symbol 解析、两版阈值公式、
  modelPolicies 覆盖、auto=false、配置形状判别；新增 `root-wiring.test.mjs`（2 例）：
  0.4 形状 ctx（读 `ctx.root` 抛错）下命令桥与外部监听挂 symbol 根。
- 隔离实测（DSH 0.4.0-rc.2 + 便携 Node 24.24.0 + 独立 `DSH_HOME`）：
  - headless：真实 engines 安装检查通过；`context_usage` 窗口 1,048,576 / 报警线 420,000 /
    自动线 **943,718**；`compact_context` 真压缩折叠 10 节点 / 约 9,022 tokens（32,822 → 25,965），
    存档 raw + 骨架 + 记忆索引齐全。
  - Web profile（预设隔离）：`compact_context` 返回 **queued**；回合结束后 `/compact` 执行
    （17 节点 / 13,213 tokens）；会话日志 `command/run` → `compaction/summary`（带 `sourceCommandId`）
    → `user/message(kind=plugin:dsh-tool-compact)` 的 [cache-resume] → 新回合回复，
    `state.json` 无 wakeFailure。手敲 `/compact` 的折叠被外部监听补录进折叠层表。
  - 0.2.0-rc.2：窗口 1,000,000 / 自动线 678,464 / immediate；0.2.2-rc.5：1,048,576 窗口 /
    自动线 727,040；均正常加载与运行。

### 文档

- README 兼容性章节改为 0.2.x + 0.4.x 矩阵，并注明视频/旧文案里的「67 万」是 0.2.x 的自动压缩线口径
  （0.4.x 上这条线已变成 90 万；插件显示的 `autoThresholdTokens` 会自动按版本取对）。

## 1.4.0 — 2026-12-08（compact 0.4.5 / usage 0.1.6）

### 兼容

- **适配 DSH 0.2.2-rc.5 的会话级模型选择**。0.2.1 起，用户在会话中途换模型会记录成
  持久选择（`agent.model.current()`），而 `agent.options.provider/model` 退化为
  「还没有选择或请求记录」时的回退值。两个工具原来只读 `options`，换模型后仍按启动时的
  默认模型算窗口 / 档位；现在统一先读 `agent.model.current()`，读不到再回退 `options`。
- 同一份代码继续兼容 **0.2.0-rc.2**：旧版 Agent 没有 `model` 属性，自动走回退分支，
  不需要版本判断。根包与两个子包都声明 `engines.dsh: ">=0.2.0-rc.2 <0.3.0"`。
- 其余用到的接口（`tools.register`、`tokenMeter.measure`、`compaction.compactRegion`、
  `commands.execute`、`llm.resolveModelInfo`、`systemPrompt.context`、`session/event`、
  `agent/status`、`agent.followup`）在两个版本间签名一致，未做改动。

### 测试

- 新增 6 个用例：`agent.model.current()` 优先于 `options`、无 `model` 的旧版回退、
  `current()` 返回空或抛错时的回退（compact 3 / usage 3）。

## 1.3.0 — 2026-12-05（compact 0.4.4 / usage 0.1.5）

### 新增

- **外部折叠也进表**。折叠层表以前只记插件自己发起的折叠（`compact_context`、命令桥排队的 `/compact`），
  但另外两条路同样会折掉历史却不经过插件：用户（或别的插件、脚本）手敲的 `/compact`，
  以及 DSH 自己到线时的自动压缩。它们的原文一直在 append-only 日志里，缺的只是"没人编目"，
  于是表会得两种病：**层号断档**（表里第 4 层其实是真实第 6 层）与**回查漏层**（表是唯一入口，
  没进表的历史等于找不到）。
  现在这两条路都会补录一行，来源写在「为什么压」列：
  `外部折叠：用户或脚本执行 /compact（不经过插件）` / `外部折叠：DSH 到线自动压缩`。
- **回补历史漏层**：插件第一次见到某个会话时，扫一遍该会话的内存快照（`snapshotEvents()`），
  把表里没有的折叠层从日志里重新导出成档案并补行，行尾标 `（回补）`。
  只补这个会话**自己**的折叠（子会话不复制父会话的档），每轮最多 8 层，跑在事件循环下一拍。
- 配置项 `archiveExternalFolds`、`backfillExternalFolds`（默认都开）。

### 修复

- 老 `index.md` 里那句「用户自己手敲的 `/compact` 不经过插件，不会出现在这里」现在是假的了。
  索引文件不会因为升级而重写，所以插件每次建表/补行时做一次字符串迁移把它换掉（幂等，表行不动）。
- 测试会往真实诊断日志 `~/.dsh/logs/tool-compact-bridge.log` 里写假记录（`queued /compact for gent-nv2`
  这种），以后排障会被带偏；现在测试把 `DSH_HOME` 改指临时目录。
- 排障表补一行：诊断日志在桌面版是 `~/.dsh/profiles/desktop/logs/`，不是 `~/.dsh/logs/`
  （`DSH_HOME` 未设时按进程工作目录解析）。

### 实测

- 升级重启后第一次回补就补中一层真的洞：主会话 `seq 8..1996`（805 事件 / 344,120 tokens），
  是 2026-11-22 一次外部 `/compact` 折掉的整段开头历史，此前从未进表。

## 1.2.0 — 2026-12-05（compact 0.4.3 / usage 0.1.5）

### 新增

- **运行版本自证**：两个工具的 notes 里多一行
  `运行版本：dsh-context-toolkit 1.2.0（compact 0.4.3 / usage 0.1.5）· 构建于 …`。
  版本信息在打包时由 `tools/build.mjs` 写进子包的 `lib/build-info.json`，运行时读它；
  读不到（单独安装 / 开发态）就退回自己的 `package.json` 并注明"这一行只代表本插件"，
  两者都没有就不输出这一行——**宁可不说，也不说错**。
  这是 "装完 tgz 到底重启了没" 的唯一运行时证据。
- **老层瘦身**：最近 `retainRawLayers`（默认 3）层之外的原文自动压成 `.jsonl.gz`，
  实测 **4.7 : 1**（13 天 24 层 109 MB → 约 23 MB）。骨架 `.md` 永远不压。
  压缩顺序锁死为「gzip → 解压回来逐字节比对 → 一致才删原件」，任何一步失败都保留原文件；
  太小的层（< 64 KB）不压；索引里永远记逻辑名 `.jsonl`，表不会因压缩而分叉。
- 配置项 `retainRawLayers`、`compressOldLayers`；`index.md` 的「折叠层」表补了一句
  "老层原文可能是 `.gz`，取之前先解压"。

### 修复

- 打包脚本原来把子包源码目录写死成"并列目录"，克隆仓库后无法直接构建；
  现在优先找 `packages/<名字>/`，再退回并列目录。

## 1.1.0 — 2026-12-05（compact 0.4.2 / usage 0.1.4）

### 新增

- **模型档位**：阈值不再写死给某一个模型。先按模型 id 识别档位
  （`high` 腐烂点约 380K / `medium` 约 300K / `low` 约 184K），再折算观察线与报警线。
  1M 窗口下三档分别是 320K/420K、250K/330K、150K/200K。
- **认不出的模型走 `medium`**（保守默认）。早压只损失一点上下文，晚压会让模型在腐烂的
  上下文里做错事——所以猜错要往保守方向猜。
- `context_usage` 的 notes 多一行「这次用的是哪一档、为什么、比例是多少」，
  并给出换档 / 精调的写法。
- 配置项 `tier`，以及 `absoluteWatch` / `absoluteAct` / `watchRatio` / `actRatio` 覆盖。

### 修复

- **拿不到模型窗口时不再抛错**。以前 `llm.resolveModelInfo` 失败会直接报错，
  换一台机器可能一上来就卡住；现在照常返回占用统计，把三段水位标成"不可用"，
  并提示在配置里写死 `window`。`context_usage` 的渲染也相应分成两条分支。

### 变更

- 「线为什么画在这儿」改成按当前档位的腐烂点说话，不再写死 320K/420K。
- 观察带 / 报警带提示里的数字改成按当前窗口与档位动态生成。

### 测试

- 40 个用例（bands 13 / notes 12 / tiers 15）。

## 1.0.0 — 2026-12-02（compact 0.4.2 / usage 0.1.3）

### 新增

- 把两个插件合并成**一个组合包**分发：根包只做容器，两个子插件以 npm
  `bundledDependencies` 装进包内，装一个 tgz 就同时得到 `compact_context` 与 `context_usage`。
- `install.ps1`：备份 manifest → 登记 → `pnpm install` → 提示重启，并可一键卸载。

### 变更

- 安全线下调到 **320K / 420K**（原 350K / 450K）：实测 320K 之后退化已可察觉，
  420K 之后开始大面积改错代码。

### 修复

- 旧的单装（`dsh-tool-compact` / `dsh-tool-usage` 各装一份）与组合包会各注册一次同名工具；
  组合包的登记脚本会顺手清掉旧条目。

## 早期（子插件 0.x，未单独发布）

`dsh-tool-compact`

- **0.4.2** 审计修复（8 项缺陷）。
- **0.4.1** 修正折叠层档案里 `user/message` 的取文位置（v4 里在 `data.content`）。
- **0.4.0** 「折叠层」档案：每层原文（raw jsonl）+ 一行一事件的骨架誊本 + 记忆目录里的索引表，
  折叠不再等于"内容没了"。
- **0.3.x** 唤醒投递验证链：`none → inserted → claimed → history` 四级阶梯，
  确认 `[cache-resume]` 真的进了会话历史，而不是只投进收件箱；排队中断会落 `state.json`。
- **0.2.x** 命令桥：桌面 / Web profile 里 agent 取不到 `compaction` 服务时，
  改成"排到回合结束、agent 空闲后执行 `/compact`"，压完再唤醒自己。

`dsh-tool-usage`

- **0.1.3** 320K / 420K 校准。
- **0.1.2** 修「报警带提示把可用工具说成不可用」：桌面里 agent 取不到 `compaction` 服务，
  旧文案据此断言"只能由用户手敲 /compact"，实测把 agent 劝退过一次；改成按实际能力分辨。
- **0.1.1** 用 `tools.get(name, scope)` 探测 `compact_context` 是否真的可见。
- **0.1.0** 三段水位 + 每轮注入一行 + 最占地方的节点。
