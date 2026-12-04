# Changelog

版本号是**组合包**的版本号；括号里是内嵌的两个子插件版本。
升级方式都一样：装新 tgz → **重启 DSH**（DSH 不支持热重载插件）。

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
