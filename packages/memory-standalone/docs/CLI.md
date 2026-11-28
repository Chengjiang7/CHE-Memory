# CHE Memory 命令行

每个命令输出一个 JSON 信封。退出码 0 表示完成，2 表示领域裁决，3 表示参数或 Profile 错误，4 表示运行或存储错误。Profile 通过 `--profile <文件>` 或 `CHE_MEMORY_PROFILE` 指定。

| 命令 | 用途 |
|---|---|
| `init --home <目录> [--subject self] [--scope main]` | 初始化个人实例 |
| `scope add --scope <id>` | 增设 Scope |
| `ingest --text <原文> --key <稳定标识>` | 存入原文。可传 `--speaker`、`--occurred-at`、`--time-zone`、`--scope`、`--version` |
| `ingest-batch --input <history.ndjson>` | 单次打开 Ledger，流式摄取多条原文。输入 `-` 时从标准输入读取 |
| `apply --input <draft.json>` | 提交用户或程序显式提供的结构化草案 |
| `recall --question <问题>` | 可加 `--max-tokens`、`--deadline-ms`、`--max`、`--graph-visits`、`--exact`、`--scope` |
| `open --ref <id@版本>` | 打开记忆记录。按来源打开时用 `--source-id`、`--source-version` 和可选的 `--selector` |
| `deliver --preparation <id>` | 交付之前保存的召回结果，同时检查来源、范围、版本和索引水位 |
| `maintain --auto --scope <id>` | 检查阈值并继续整理。可用 `maintain --level L1` 直接触发一次 |
| `clean-original --record <id@版本>` | 清理指定的原始履历。也可用 `--source-id` 和 `--source-version` |
| `status`、`verify`、`rebuild-index` | 查询运行状态、验证 Ledger、重建 BM25 索引 |
| `backup --out <目录>`、`restore --from <备份目录>` | 保存或恢复实例 Ledger |

## 历史导入

每行一个 UTF-8 JSON 对象。

```json
{"key":"conversation-12:turn-3:user","version":"v1","speakerId":"self","occurredAt":"2026-11-25T22:30:00+08:00","timeZone":"Asia/Shanghai","text":"我通常喜欢喝乌龙茶。"}
```

批量导入先提交原文，然后按 Scope 检查本地 L1 阈值。导入中断或某一行错误时，之前的收据继续有效。以相同键和版本重跑可跳过已提交的内容。修订原文用新的来源版本。`--defer-processing` 可以把整理推迟到显式运行。

## API 和采纳决策

| 命令 | 作用 |
|---|---|
| `agent-config --enable --endpoint <兼容 API 地址> --model <模型>` | 在当前 Profile 配置推理模型。密钥从 `--api-key-env <变量名>` 读取。聊天 API 支持 JSON 模式，远程端点使用 HTTPS |
| `agent-scope --scope <id> --enable` | 允许该 Scope 把有界原文片段交给已配置的 API |
| `agent run --scope <id> --limit 20` | 继续处理积压。可用 `--source <id@版本>` 限定原文 |
| `agent status --scope <id>` | 查看已完成的片段和候选、记录以及审核状态 |
| `agent decide <候选ID> --action retain` | 采纳待审候选或确认当前候选版本 |
| `agent decide <候选ID> --action dismiss` | 关闭该候选的审核 |
| `agent decide <候选ID> --action replace --expected <id@版本>` | 明确纠正当前结论 |
| `agent decide <候选ID> --action promote --expected <id@版本>` | 以明确决议晋升一个候选为确定事实 |

`agent-config --disable` 关闭整个 Profile，`agent-scope --scope <id> --disable` 关闭指定 Scope。每次出域前读取当前 Profile。API 失败时保留原文和已提交结果，后续运行从尚未处理的片段继续。两层权限关闭时，本地原文保存、BM25 查询和 L1 整理照常。

## 本机向量

```powershell
.\che-memory.cmd embedding-config --enable --endpoint http://127.0.0.1:11434/v1 --model your-embedding-model
.\che-memory.cmd embedding-scope --scope main --enable
.\che-memory.cmd index vectors --scope main --limit 256
```

导入大批历史后可以重复执行 `index vectors` 补齐。索引只处理当前获授权 Scope。模型变更会切换向量缓存版本。查询期间本机向量服务超时或暂缺时，BM25 和结构化检索继续提供结果。

## 召回与预算

`maxTokens` 用保守的 UTF-8 字节预算计算片段文本。超出预算的原始片段保留定位和截断状态。引用可用原文时，`open` 支持定位到该摘录。召回包含证据状态、覆盖范围、冲突和候选片段。原文清理后，已形成的结构化记忆仍可召回，原文证据标为不可回查。


## v2.4 新增命令

- `retrieve --profile <profile.json> --question <文本> [--level L0|L1|L2] [--flush-pending] [--raw-only]`：按快路径/四路 RRF 融合执行检索并按 L0/L1/L2 渐进展开。
- `impressions list|query|upsert|history|rebuild|import-legacy --profile <profile.json>`：管理多视角 `peer_card`、专题 `mental_model` 与只读保护 `self_block`（统一由 Ledger 持久化、授权、版本校验；旧事件日志可显式导入）。
- `queue pending|drain --profile <profile.json> [--limit N]`：查看或排空持久化后台任务队列。

- `maintain --profile <profile.json> --deep`：运行一批深度 Dreaming（需配置记忆整理模型）。
- `retrieve --profile <profile.json> --question <文本> --level L2`：通过授权 open 展开原始证据，按预算追加同会话邻近历史。

## R2 新增独立命令

参见 [Lite 1.0 交付说明](../../../docs/LITE-1.0.md)。支持 retrieval-config/scope、reconstruction-config/scope、dreaming-config/scope；agent-config 增加 --audit / --no-audit；dreaming-config 增加 --deep-rounds 1..6；retrieve 增加 --semantic / --no-semantic、--max-rounds、--thread-id、--auto-fast-path；queue worker 在单写者会话内持续执行后台任务，Ctrl+C 停止。

## Lite 1.0 默认行为

`retrieve` 默认启用快路径和单轮搜索。`--deep` 默认两轮，`--no-auto-fast-path` 关闭快路径，`--max-rounds` 可覆盖轮数。`summaryCache: lazy` 为 Profile 默认；`disk` 启用磁盘预生成摘要。
