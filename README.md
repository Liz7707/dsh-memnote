# dsh-memnote

DSH 的跨会话记忆（MVP 0.1.0）：项目级索引快照 + 零 LLM 的踩坑捕获 + 失败时推送解法。

> 设计依据：`reports/2026-12-04-DSH记忆系统-自研可行性与设计.md`
> 实现与验收记录：`reports/2026-12-04-dsh-memnote-MVP实现与验收.md`

## 它做什么

| 能力 | 机制 | 成本 |
|---|---|---|
| 会话背景注入 | 每个 agent 创建时注册一段**冻结**的索引（≤1.4KB 项目 + 0.4KB 用户偏好），全会话字节不变 | ≈500 token/会话，走缓存 |
| 踩坑捕获 | `tools/result` 观察失败 → 记 draft lesson；同工具换参数成功后补解法；**第二次**出现或成功配对后转 confirmed | 零 LLM |
| 失败推送 | `tools/post-execute` 在失败结果尾部追加 `[记忆命中 #id]` 小抄（≤200 字） | 只在失败时 |
| 显式记忆 | `dshmem_remember`（scope=project/user） | 一次工具调用 |
| 检索 | `dshmem_search` / `dshmem_read`（关键词 + 中文 bigram，无向量） | 按需 |
| 遗忘 | `dshmem_forget` → 墓碑（只留 id/hash/reason） | — |
| 统计 | `dshmem_stats` | — |
| **体检看板** | `dshmem_report` 生成 `report.html`（注入成本 / 推送有效率 / 复发 / 重复交代 / 近 14 天事件），**只读** | 不调模型 |

**不做**：向量检索、每轮注入、自动改 `AGENTS.md`、后台 LLM。

## 控制面板（设置 → 记忆）

在 DSH 的 **设置 → 记忆** 里打开（注册为 `settings.section`，`id: memory-panel`）。面板会读写本插件的存储，**不是**只读看板：

| 区块 | 内容 |
|---|---|
| 概览 | 已确认/草稿/归档、平均注入字符与预算、推送有效率、重复交代 |
| 开关 | 自动捕获、失败推送、注入提示、项目索引预算（拖动即生效，写入 `settings.json` 持久化） |
| 待确认队列 | 草稿逐条「确认 / 拒绝 / 编辑 / 置顶 / 删除」 |
| 全部记忆 | 按状态筛选 + 关键词搜索（服务端过滤、分页「加载更多」），归档项可「恢复」 |
| 维护 | 生成体检看板、重建索引快照（下次会话生效）、GC 预演、执行 GC |
| 晋升 | 两段式：先出「完整文件内容」给你预览和直接编辑，确认后才写盘；项目级写 `<项目>/AGENTS.md`，用户级写 `~/.dsh/AGENTS.md`；文件不存在时可确认新建；原文件先备份 |
| 索引预览 | 当前会注入的原文与字数 |

安全：路由前缀 `/memory-panel`，每个请求先过 `ctx.connection.admit`（缺失即失败关闭）；**写请求还要求** `content-type: application/json`、`x-dshmem: panel` 自定义头、同源 Origin；请求体上限 256 KiB。

## GC（按设计 §3.6 / §3.6.1）

| 项 | 行为 |
|---|---|
| 触发 | **自动**：距上次 ≥7 天 + 期间 ≥5 个会话 +（索引压力 ≥80% 或 confirmed >200）。也可在面板手动预演/执行 |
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
```

## 安装 / 卸载

```powershell
# 从 GitHub 安装（换电脑用这个；把 <用户名> 换成你的 GitHub 账号）
dsh plugin --profile desktop add github:<用户名>/dsh-memnote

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

> 注意：「用过」= 被注入，不等于被采纳；采纳只能靠推送有效率与复发间接看。这是设计上的已知边界，不粉饰。

手工验收步骤（开发时用）：

1. 新会话问：`dshmem_stats` 应返回 `total 0 / file ...dsh-memnote\records.json`。
2. 说"记住：本机 desktop profile 改完必须重启宿主"→ 模型调 `dshmem_remember`，`dshmem_stats` 变 1。
3. **再开一个新会话**，`dshmem_search query=重启` 应命中；索引里应出现该条（快照语义：本会话写入不改变本会话注入）。
4. 制造一次工具失败（如 `pwsh: Get-ChildItem 'C:\不存在'`），`dshmem_stats` 应出现 draft；再失败一次同形态 → confirmed。
5. 再看 `$DSH_HOME\dsh-memnote\audit.jsonl`：应有 `inject` / `capture-failure` / `push` 记录。