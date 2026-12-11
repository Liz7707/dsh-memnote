# dsh-memnote

DSH 的跨会话记忆（0.2.0）：项目级索引快照 + 确定性踩坑捕获 + 可选的模型复盘 + 失败时推送解法。

> 设计依据与验收记录在作者的本地工作区 `reports/` 里，未随仓库发布；仓库只含插件代码、测试与使用说明。

## 它做什么

| 能力 | 机制 | 成本 |
|---|---|---|
| 会话背景注入 | 每个 agent 创建时注册一段**冻结**的索引（≤1.4KB 项目 + 0.4KB 用户偏好），全会话字节不变 | ≈500 token/会话，走缓存 |
| 踩坑捕获 | `tools/result` 观察失败 → 按**错误类**记 draft；同工具换参数成功后记录「失败命令 → 成功命令」；同类复发 `>= aiMinRecurrence` 次才转 confirmed | 零 LLM |
| AI 复盘 | 复发且有成功样本时，后台调一次模型，产出「根因 + 可执行解法」，写入记忆并标 `resolutionSource: ai` | 每次约几百 token，有每日上限 |
| 失败推送 | `tools/post-execute` 在失败结果尾部追加 `[记忆命中 #id]` 小抄（≤200 字） | 只在失败时 |
| 显式记忆 | `dshmem_remember`（scope=project/user） | 一次工具调用 |
| 检索 | `dshmem_search` / `dshmem_read`（关键词 + 中文 bigram，无向量） | 按需 |
| 遗忘 | `dshmem_forget` → 墓碑（只留 id/hash/reason） | — |
| 统计 | `dshmem_stats`（含 AI 调用次数、token、估算成本） | — |
| 单条复盘 | `dshmem_analyze <id>` 手动触发一次模型复盘（绕过每日上限） | 一次调用 |
| **体检看板** | `dshmem_report` 生成 `report.html`（注入成本 / 推送有效率 / 复发 / 重复交代 / **AI 成本** / 近 14 天事件） | 不调模型 |

**不做**：向量检索、每轮注入、自动改 `AGENTS.md`。审批被拒、运行被用户取消也**不算踩坑**，不进记忆。

## AI 复盘与成本账本

- 触发：错误类复发 ≥ `aiMinRecurrence`（默认 2）且已经观察到成功调用；`aiAuto: false` 时只在面板/工具手动触发。
- 路由：默认用捕获失败的那个会话自己的 provider/model；也可用 `aiProvider` + `aiModel` 固定。
- 契约：只接受严格 JSON `{cause, fix, confidence}`；解析失败、密钥样式、超时、非 stop 结束都算失败，**不写入记忆**。
- 上限：`aiMaxCallsPerDay` / `aiMaxTokensPerDay` 是硬上限，超了当天跳过并在 audit 写 `ai-skip`。
- 账本：每次调用（含失败）追加一行到 `$DSH_HOME/dsh-memnote/llm.jsonl`：

  ```json
  {"at":1796870000000,"ok":true,"recordId":"…","provider":"deepseek","model":"…",
   "purpose":"memnote-summary","ms":1830,"usage":{"inputTokens":850,"outputTokens":120},
   "costUsd":0.0004,"sessionId":"…"}
  ```

- 成本：token 来自供应商返回；金额按 `aiPriceInputPerM` / `aiPriceOutputPerM` / `aiPriceCacheReadPerM`（USD/百万 token）估算，**不是账单**。`report.html` 与 `dshmem_stats` 都会汇总总成本、今日成本、按模型分组。

## 控制面板（设置 → 记忆）

在 DSH 的 **设置 → 记忆** 里打开（注册为 `settings.section`，`id: memory-panel`）。面板会读写本插件的存储，**不是**只读看板。分五个页签：

| 页签 | 内容 |
|---|---|
| 概览 | 累计记忆、注入次数/字数、AI 成本、推送；注入成本/推送有效率/今日 AI 成本/重复交代四张卡；近 14 天事件柱状图；待确认速览 |
| 记忆 | 状态与类型分布、自动捕获/推送/AI 复盘开关、索引预算、待确认队列、全部记忆（筛选/搜索/分页）、置顶/编辑/删除/晋升 |
| AI 成本 | 累计与今日估算成本、昨日对比、单次均价、成功率；今日调用/Token 预算进度；最近调用明细；按模型汇总；单价说明 |
| 趋势 | 7/14 天事件与 AI 成本柱状图、逐日明细表、复发/重复/注入/捕获信号、复发最多的记忆 |
| 维护 | 生成体检看板、重建索引快照、GC 预演/执行、数据文件与 AI 配置摘要、索引预览 |

安全：路由前缀 `/memory-panel`，每个请求先过 `ctx.connection.admit`（缺失即失败关闭）；**写请求还要求** `content-type: application/json`、`x-dshmem: panel` 自定义头、同源 Origin；请求体上限 256 KiB。

## GC（按设计 §3.6 / §3.6.1）

| 项 | 行为 |
|---|---|
| 触发 | **自动**：新增 ≥40 条即跑；否则距上次 ≥7 天 + 期间 ≥5 个会话 +（索引压力 ≥80% 或 confirmed >200）。也可在面板手动预演/执行 |
| 策略档 | `gcPolicy`：`conservative`（180/60/60 天，不封存）/ `standard`（90/30/30 天，365 天封存）/ `aggressive`（30/14/14 天，180 天封存） |
| 阶段 | 合并**标题 >0.85 且正文 ≥0.5** 的近似条（保留证据分最高者）→ 相对日期改绝对 → 按策略归档陈旧低置信 → 合并重复旧条 30 天后墓碑 + 超期草稿墓碑 → 超期冷档封存 |
| 封存 | 写 `archive-YYYY.md`（按 kind 分组、带 id 与证据会话），库里**一年只留一行指针** |
| 安全 | 单次最多改动全库 **15%**；运行前备份 `records.json.bak.<ts>`；写 `gc.jsonl`；**confirmed 永不直接删除**；用户手动拒绝的条目不自动墓碑（只标 `deprecated`） |
| 预演 | 「GC 预演」只出计划，不动库 |

## 数据

- 默认目录：`$DSH_HOME/dsh-memnote`（`records.json` + `audit.jsonl` + `snapshots/` + `report.html`）
- 项目隔离键：最近的 `.git` 祖先目录，否则 `realpath(cwd)`
- 确认条目上限：每项目 300、用户级 100；超了把分数最低的降为 `archived`（不删）
- 检索/读取默认只在本项目 + 用户级内；跨项目必须显式 `allProjects: true`
- 草稿对模型不可见（面板除外），只有 confirmed 才参与检索与注入

## 配置（profile 的 `cordis.patch.yml`）

```yaml
- id: memnote
  config:
    maxIndexChars: 600
    maxUserChars: 200
    autoCapture: true
    pushOnFailure: true
    promptHint: true
    aiEnabled: true          # 关掉 = 只做确定性捕获
    aiAuto: true             # 复发且有成功样本时自动复盘
    aiProvider: ''           # 留空 = 用捕获失败的那个会话的路由
    aiModel: ''
    aiMinRecurrence: 2
    aiMaxCallsPerDay: 30
    aiMaxTokensPerDay: 200000
    aiMaxOutputTokens: 400
    aiTimeoutMs: 60000
    aiPriceInputPerM: 0.27   # USD / 1M token，仅用于估算
    aiPriceOutputPerM: 1.10
    aiPriceCacheReadPerM: 0.07
```

## 安装 / 卸载

```powershell
# 从 GitHub 安装（换电脑用这个）
dsh plugin --profile desktop add github:Liz7707/dsh-memnote

# 本地开发：link 当前目录
dsh plugin --profile desktop add link:<插件目录>

# 卸载
dsh plugin --profile desktop remove dsh-memnote
```

> **仓库只含代码，不含记忆数据。** 记忆在 `$DSH_HOME/dsh-memnote`，不会随 GitHub 同步；换电脑想要旧记忆，需要单独拷这个目录（或以后做导出/导入）。

宿主插件改动后需重启 DSH；打包热更可先 `set_plugin` 关再开。

## 验收（不靠"感觉变聪明了"）

**先看板，再谈效果**：说「生成记忆体检报告」→ 模型调 `dshmem_report` → 打开 `$DSH_HOME/dsh-memnote/report.html`（DSH 侧栏浏览器可直接开）。看板把四个数算好，不需要人工数：

| 指标 | 算法 | 它回答什么 |
|---|---|---|
| 注入成本 | `inject.chars` 的均值 / 最近值 / 预算占比 | 记忆是不是越来越占前缀 |
| 推送有效率 | 推送后 30 分钟内同指纹是否再失败 | 这一次到底有没有救到 |
| 复发 | 推送后同指纹再次失败的次数 | 记忆是不是没被用上 |
| 重复交代 | 已确认记录标题的 bigram 相似度 ≥0.8 对数 | 同一件事是不是被说了两遍 |

> 注意：记忆不再记录“用过次数”。被注入只代表进了上下文，不等于被采纳；采纳只能靠推送有效率、复发与后续调用是否换参数成功间接看。这是设计上的已知边界，不粉饰。

手工验收步骤（开发时用）：

1. 新会话问：`dshmem_stats` 应返回 `total 0 / file ...dsh-memnote\records.json`。
2. 说"记住：本机 desktop profile 改完必须重启宿主"→ 模型调 `dshmem_remember`，`dshmem_stats` 变 1。
3. **再开一个新会话**，`dshmem_search query=重启` 应命中；索引里应出现该条（快照语义：本会话写入不改变本会话注入）。
4. 制造一次工具失败（如 `pwsh: Get-ChildItem 'C:\不存在'`），`dshmem_stats` 应出现 draft；再让**同类**错误出现一次并随后成功 → confirmed；索引里出现的是「失败命令 → 成功命令」，不是占位话术。
5. 若 `aiEnabled`，同类复发且成功样本存在时应产生一次复盘：`llm.jsonl` 多一行、`dshmem_stats` 的 `llmCalls` 增加、该记录 `resolutionSource` 变为 `ai`；也可用 `dshmem_analyze <id>` 手动触发。
6. 再看 `$DSH_HOME\dsh-memnote\audit.jsonl`：应有 `inject` / `capture-failure` / `capture-success` / `push` / `ai-summary`（或 `ai-fail`/`ai-skip`）记录。