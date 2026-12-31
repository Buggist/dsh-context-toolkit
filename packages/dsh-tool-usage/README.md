# dsh-tool-usage

> 让 agent 看得见自己的上下文用量。健康带只报数字；进了危险区给出明确的压缩流程要求——先压后答。

DSH 的 `tokenMeter` 一直在算用量，但读数只喂给 UI 投影——**模型自己完全看不见**。
这个插件补上那一环：一个工具 `context_usage`，外加每轮一行极简水位。

配套：[`dsh-tool-compact`](../dsh-tool-compact/) 负责"动手压"，本插件负责"看得见"。
两者合起来才是完整的"agent 自主管理上下文"。

## 三段水位

上下文约 **320K 起开始腐烂**（远处细节变模糊、指令跟随变松、重复与跑偏变多），
**420K 之后急剧恶化**——会开始大面积改错代码、引入 bug。但那两个数字只对
**抗腐烂能力顶级**的模型成立：同样的 1M 窗口，另一批主流模型在 ~180K 就撞工程硬上限。

所以 0.1.4 起改成**「先给模型定档，再按档折算」**，不需要用户填任何数字：

| 档 | 腐烂点约 | 比例（观察 / 报警） | 1M 窗口下折算成 |
|---|---|---|---|
| `high` | 380K | 0.32 / 0.42 | 320K / 420K |
| `medium`（默认） | 300K | 0.25 / 0.33 | 250K / 330K |
| `low` | 184K | 0.15 / 0.20 | 150K / 200K |

已收录模型（按 id 子串匹配、大小写不敏感）：`high` = deepseek-v4.1-flash / deepseek-flash、
glm-5.2、kimi-k3；`medium` = deepseek-v4-pro、claude-opus-4.6/4.8、gemini-3.1-pro、gpt-5.5；
`low` = qwen3.7-max、mimo-v2.5-pro。**认不出的一律走 medium**——早压只损失一点上下文，
晚压会让模型在腐烂的上下文里做错事，所以猜错要往保守方向猜。

三条线（1M 窗口、high 档的实际值）：

| 段 | 区间 | 注入行的样子（节选） | 本意 |
|---|---|---|---|
| 健康 | < 320K | `ctx ~25% of 1000K · 145K to act-line` | 不用管 |
| 观察 | 320K–420K | `… · 40K to act-line · watch: 危险区，找闭环点——用户新输入若不属于当前任务（上一任务已闭环），就视为压缩点：先调 compact_context（带 memory，把用户新需求记成下一步第一动作）存档并压缩，再处理新输入；若返回 queued，就结束本轮等唤醒。别等用户提醒，也别先答用户或等下一轮。` | **换新任务即闭环点：先压后答** |
| 报警 | ≥ 420K | `ctx ~42% of 1000K · past act-line · act: 已过报警线——先调 compact_context（…）存档并压缩，再处理用户输入；用户输入不高于压缩优先级，不得先答用户或等下一轮（用户明确说先别压除外）；返回 queued 就结束本轮等唤醒。` | **立即先压后答** |

观察带的用意值得展开：320K 时还"能干活"，但**下一个闭环点不保证会来**。
所以从 0.1.8 起把"闭环点"写进注入行：**只要用户的新输入不属于当前任务（上一任务视为已闭环），
这一刻就是最合适的压缩点——先调 compact_context 存档并压缩，再处理新输入（返回 queued 时等唤醒）**；
压缩优先级不低于用户输入，不再用"先答完用户再说"拖到下一轮（用户明确说"先别压"除外）。
如果跳过眼前的闭环点继续做，撞到 420K 时还没等到新的落点，就只能在
「强行打断任务」和「拖着腐烂的上下文低效工作」之间二选一——两条都很贵。

阈值不是硬编码的绝对数，而是**「绝对上限与窗口比例取小」**，档位只换比例与上限：

```
watchAt = min(档位上限, 档位比例 × 窗口, 80% × actAt)
actAt   = min(档位上限, 档位比例 × 窗口, 85% × DSH 自动压缩线)
```

所以 1M 窗口的 high 档正好是 320K / 420K；200K 窗口自动变成 64K / 84K；128K 窗口的报警线
会被自动压缩线钳住。档位、比例、绝对上限都能在配置里覆盖。

> 兼容性：同一份代码同时支持 DSH **0.2.x（0.2.0-rc.2 起）与 0.4.x（0.4.0-rc.1 起）**
> （`engines.dsh: ">=0.2.0-rc.2 <0.3.0-0 || >=0.4.0-rc.1 <0.5.0-0"`，0.3.x 未验证不声明）。
> **DSH 自动压缩线随版本变**：0.2.x 是 `floor(min(W×0.8, W−O−65,536))`，0.4.x 是
> `floor(min(W×0.9, W−32,768))`（不扣输出预留 O；1M 窗口从 678,464 变成 900,000）。
> 0.1.7 起优先读 `compaction` 服务解析后的 config（含 modelPolicies 的精确路由覆盖）；
> 该服务在桌面/Web 预设里取不到时，按 `profileContext.runtimeVersion` 判版本；都拿不到才按 0.2 公式兜底。

> 这个数字是**校出来的，不是猜的**：0.1.2 曾按社区经验写 350K / 450K，
> 2026-12-02 的实践表明偏乐观（350K 时腐烂已经相当明显），于是下调到 320K / 420K。
> 那次校准只覆盖了 DS4.1-Flash——档位表就是把同一个方法推广到其它模型。

> 到了观察带 / 报警带，`context_usage` 的 `notes` 会附一句「线为什么画在这儿」：
> 该档腐烂点、按本窗口折成的两条线、报警线比 DSH 自动压缩线早多少（0.2.x 的 1M 窗口下早约 258K；0.4.x 自动线更高，早约 480K）。
> 健康带不追加——那时不需要关心原因。写这段话的缘由：只给动作不给理由时，
> agent 会拿"离自动线还有 15 万 token"当理由，自己把压缩推掉（2026-11-23 实测）。
> 另有一行「档位是从哪来的」（配置指定 / 按模型识别 / 未收录走默认），便于排障。
>
> 0.1.6 起「按哪个模型识别」读的是**会话当前的选择**（DSH 0.2.1+ 的 `agent.model.current()`），
> 不再只读启动时的 `agent.options`——所以你在会话中途换模型后，档位与两条线会跟着换。
> 老版本 DSH（0.2.0-rc.2）没有这个接口，自动回退到 `options`，行为与以前一致。

## 工具 `context_usage`

返回（全部整数，可直接对照）：

| 字段 | 含义 |
|---|---|
| `band` | `healthy` / `watch` / `act` |
| `surfaceTokens` / `window` / `ratioPct` | 当前用量、窗口、占比 |
| `watchAtTokens` / `actAtTokens` | 两条线 |
| `headroomToAct` | 距报警线还有多少 |
| `autoThresholdTokens` / `headroomToAuto` | DSH 自动压缩线，以及距它多远（0 表示当前窗口下不会触发） |
| `topSegments` | 最占地方的 N 个节点：`seq` / `kind` / `tokens` / 前 60 字 |
| `byType` | 按种类汇总（user / assistant / tool-result / checkpoint…） |
| `injectedLine` | 本轮注入行原文（方便自查"我看到的和工具说的是不是一回事"） |
| `notes` | 口径说明与段位对应的动作提示 |

**它报告数字，不替 agent 判断时机；但到了危险区，注入行与 notes 会给出流程要求**。
出现"最占地方的是 3 条 tool result"时，可以先落盘、裁剪或把结论写进文件**再**压缩——
但别因此把"先压后答"拖到下一轮：压缩有损、还废 KV 缓存，所以没到线别反复压；到线了就该压。

## 每轮注入（可关）

`systemPrompt.context` 注册**一次**即可按 agent 区分：组装时 `context.agent` 就是当前
agent（子 agent 也一样），所以父/子各拿各的。文本**离散化**（百分比 5% 台阶、剩余空间
按窗口缩放），数字不变时 DSH 的 runtime-context 不重发快照，常驻成本≈0。

关掉它：配置里 `inject: false`，只剩工具。

## 安装

```powershell
# tgz（标准路线）
npm pack --pack-destination dist
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Tarball .\dist\dsh-tool-usage-<ver>.tgz

# 或开发态 link
cd <profile 目录>
pnpm add "link:<本目录>"
# 并把 "dsh-tool-usage" 加进 package.json 的 dsh.profile.bundles
```

配置写在 profile 的 `cordis.patch.yml`：

```yaml
- id: tool-usage
  config:
    inject: true        # false = 只要工具
    tier: ''            # high | medium | low；空 = 按模型 id 自动识别
    absoluteWatch: 0    # >0 时覆盖档位的绝对上限
    absoluteAct: 0
    watchRatio: 0       # >0 时覆盖档位比例
    actRatio: 0
    window: 0           # >0 时写死窗口，跳过 llm 解析
    topN: 5
```

## 已知限制

- **桌面 / Web profile 已实测通过**（2026-11-23 02:55）：装进 desktop profile 后
  **无需重启**，工具与注入行同时生效（注入行实测：`ctx ~20% of 1000K · 225K to act-line`）。
  说明 `tokenMeter` / `systemPrompt` / `llm` 三个主机平面服务在预设 `isolate` realm 下都能取到，
  主机平面注册的 prompt section 也会被装配进 agent 的 prompt。
- 本插件**不做压缩**。桌面里 agent 拿不到 `compaction` 服务，但装了 `dsh-tool-compact`
  的话 `compact_context` 仍可用——它走命令桥，在回合结束后替你执行 `/compact`；
  只有在没有那个工具时才需要用户自己敲 `/compact`。
  （0.1.0 的文案在这里断言过"只能由用户执行"，2026-11-23 实测把 agent 劝退过一次，0.1.1 按实际能力分辨。）
- 数字是 4 字符/token 的启发式估价，中文通常低估 1.2–1.7 倍。
- 阈值来自社区观测，会随模型版本变——请当默认值，而不是真理。
- **拿不到窗口时不报错**：如果 `llm.resolveModelInfo` 没给出 `contextWindow`，
  工具会照常返回占用统计，但把三段水位标成"不可用"并提示在配置里写死 `window`
  （0.1.3 及以前是直接抛错，换台机器就可能一上来就卡住）。

## 测试

```powershell
node tests\bands.test.mjs     # 13 个用例：阈值、段位边界、量化稳定性、文案
node tests\notes.test.mjs     # 14 个用例：压缩路径提示、工具可见性探测、线的来历、描述同向
node tests\tiers.test.mjs     # 18 个用例：档位表、模型识别、降级、覆盖优先级
node tests\compat.test.mjs    # 8 个用例：0.4 自动压缩线公式与配置形状
node tests\version.test.mjs   # 8 个用例：运行版本自证
```

端到端（隔离 profile，不动桌面会话）：

```powershell
dsh headless --json "调用 context_usage，并把 prompt 里以 ctx ~ 开头的那一行照抄出来。"
```
