# CHE-Memory Lite 1.0

轻量、独立、本地优先的 CHE Agentic Memory 插件。以 R6-stage2 为基线分支，保留 CHE 权威纯文件 Ledger 与四操作契约，不修改 Pro 工程。

## 快速开始（Windows 11 / Node.js 22+）

解压后在工程根目录运行 PowerShell。**无需 npm install 即可运行原生版本。**

```powershell
.\che-memory.cmd version
.\che-memory.cmd init --home .\my-memory
.\che-memory.cmd ingest --profile .\my-memory\profile.json --key demo-001 --speaker self --text "我喜欢喝乌龙茶。"
.\che-memory.cmd retrieve --profile .\my-memory\profile.json --question "喜欢什么茶？" --level L2
npm test
```

Linux/macOS 可将 `.\che-memory.cmd` 替换成 `node packages/memory-standalone/bin/che-memory.mjs`。Windows 尚未实机验收。默认不发送外部模型请求。初始化路径不要指向现有 Pro 的活跃数据目录。

### 可选 Ajv

将 `CHE-Memory-Lite-1.0-Ajv.zip` 解压到工程根目录（得到 `node_modules/`），或执行 `npm ci` 联网安装锁定依赖。默认自动检测 Ajv，显式 `CHE_MEMORY_SCHEMA_BACKEND=native` 使用原生校验。PowerShell: `$env:CHE_MEMORY_SCHEMA_BACKEND='ajv'`。Lite 不支持 LangGraph 或 USearch 后端，请清除旧 Pro 环境变量或将 GRAPH/VECTOR 后端设置为 native。

### 接入外部通用模型（可选）

例如使用 OpenAI-compatible HTTPS API（实际端点、模型与密钥环境变量按供应商填写），API 调用需分别开启 Profile 和 Scope 授权：

```powershell
.\che-memory.cmd agent-config --profile .\my-memory\profile.json --enable --endpoint https://your-provider.example/v1 --model your-model --api-key-env CHE_MODEL_KEY
.\che-memory.cmd agent-scope --profile .\my-memory\profile.json --scope main --enable
.\che-memory.cmd agent run --profile .\my-memory\profile.json --scope main
```

密钥由本地环境变量提供，不写入 Profile。Dreaming、检索、还原、Embedding 各自独立配置，详见 [CLI 手册](packages/memory-standalone/docs/CLI.md)。模型配置与对应 Scope 许可都必须存在。未经授权不发送历史。

## Lite 的取舍

| 模块 | 实现 |
|---|---|
| Gateway | ingest/apply/recall/open、CLI、SDK、Host 基础接口 |
| Runtime | 原生状态图、文件检查点、队列、Prompt Registry、可选 Ajv |
| Encoding | extract/v4、audit/v2（可选），长期规则、约束、决策、目标及证据 |
| Consolidation | 原生单模型 Dreaming；184 KiB / 6.5 天双阈值机制保留 |
| Retrieval | 原生倒排 BM25、精确向量、时间和带权多跳关联、默认短检索 |
| Reconstruction | L0/L1/L2、按需确定性摘要、可选语义还原 |
| Engine | 原生纯文件 Ledger、权限、原子事务、版本、索引、自然遗忘 |

Lite 默认 `summaryCache: lazy`，不为每条历史预写摘要；可在受保护 Profile 设 `summaryCache: disk` 恢复磁盘摘要。显式语义预生成仍支持。普通检索默认 fast path + 1 轮搜索；CLI `retrieve --deep` 用 2 轮并关闭 fast path；`--max-rounds 1..6` 可调整。SDK 默认 1 轮，显式传入 chat 时保持原 2 轮和非 fast path 默认；调用者可覆盖 `maxRounds` / `autoFastPath`。一轮搜索并不保证只发生一次模型请求（格式错误重试仍受预算约束）。新 Profile 默认没有外部模型。保留 R6 已有提示词的完整约束，暂不通过未经实测的缩短提示词冒认质量收益。

原生模式零 npm 运行依赖；可选 Ajv 纯 JS 依赖五个包。未接入 LangGraph/USearch/Orama。Pro R6 仍为独立交付版本。两版保持既有数据格式与四操作契约；没有自动版本迁移，跨版请先备份并在副本上验收，禁止同时打开同一写入实例。

## 测试和复现

- `npm test`：核心和独立插件测试。
- `npm run test:python`：Python 3 Benchmark 适配器测试。
- `node bench/scale-r4.mjs 500`：默认 lazy 摘要规模实验；追加 `--disk-summaries` 作为对照。
- 大型 Benchmark 数据独立打包。将 `CHE-Memory-Lite-1.0-Benchmark-data.zip` 解压到工程根目录（得到 `upstream/`）再使用 `run-benchmark.cmd` 或 `npm run bench -- --help`。真实测试需要配置模型 API；不要将密钥或运行目录提交 GitHub。

[开发与验收报告](docs/LITE-1.0.md) · [技术来源](TECHNICAL_ATTRIBUTIONS.md) · [第三方声明](THIRD_PARTY_NOTICES.md) · [文件格式](docs/FILESTORE-FORMAT-v2.md)


## 中文陪伴记忆挑战赛 2.2 评测指南

本仓库同时提供完整可用的 **CHE-Memory Lite 1.0** 插件本体（MIT License）与 **Benchmark 2.2** 官方网关协议适配器（位于 `bench22_adapter/`），所有模型调用均严格通过官方计量网关（`OPENAI_BASE_URL`），无任何人物/题库专用提示词或外部网络依赖。

### 参赛系统与运行环境

- **主方案 `che-memory-unified`（推荐，三合一融合架构）**：由 `packages/` 下的 Node.js Lite 插件本体直接驱动（纯文件账本、通用中文公历/农历到期日索引、结构化状态槽位追踪、≤20 条分层候选预算、毫秒级进程内 `rewind`），通过 stdin/stdout RPC 将向量/重排/筛选全部路由至官方 `Gateway`。
  - 环境要求：**Python 3.10+**（`pip install -r bench22_adapter/requirements.txt`，仅需 `numpy>=1.24`）+ **Node.js 22+**（零必需 npm 依赖，断网原生直接运行；如已安装可选 `ajv 8.20.0` 自动启用）。
- **纯 Python 兜底方案 `che-memory`**：与 Node 插件本体采用同源通用中文日历引擎与筛选协议，**无需 Node.js**，仅需 Python 3.10+ 与 `numpy>=1.24`。

### 模型清单（全部经由官方 Gateway）

- 向量：`qwen3.7-text-embedding`（标准 10 轮合批）
- 重排：`qwen3.7-text-rerank`
- 轻量筛选与克制闸门：`deepseek-v4.1-flash`（`temperature=0`，`thinking={"type":"disabled"}`）

### 评委一键运行命令

```bash
export OPENAI_BASE_URL=http://127.0.0.1:18877/v1

# 1. 泄漏哨兵（只检索，0 答题费用）
python bench22_adapter/run_bench22.py --harness /path/to/benchmark-2.2/harness runner \
  --release /path/to/benchmark-2.2/dataset --system che-memory-unified --split dev --run eval-r1 --sentinel

# 2. M01 + M02 主榜（支持 --split dev 或 --split sealed）
python bench22_adapter/run_bench22.py --harness /path/to/benchmark-2.2/harness runner \
  --release /path/to/benchmark-2.2/dataset --system che-memory-unified --split dev --run eval-r1

# 3. Natural 自然用记忆榜
python bench22_adapter/run_bench22.py --harness /path/to/benchmark-2.2/harness natural run \
  --release /path/to/benchmark-2.2/dataset --natural /path/to/benchmark-2.2/dataset/natural \
  --system che-memory-unified --split dev --run eval-r1-nat
python bench22_adapter/run_bench22.py --harness /path/to/benchmark-2.2/harness natural judge \
  --release /path/to/benchmark-2.2/dataset --natural /path/to/benchmark-2.2/dataset/natural \
  --system che-memory-unified --split dev --run eval-r1-nat
python bench22_adapter/run_bench22.py --harness /path/to/benchmark-2.2/harness natural summarize \
  --release /path/to/benchmark-2.2/dataset --natural /path/to/benchmark-2.2/dataset/natural \
  --system che-memory-unified --split dev --run eval-r1-nat
```

*(如评测机未预装 Node.js 22+，将上述 `--system che-memory-unified` 替换为 `--system che-memory` 即可纯 Python 运行。)*

### 离线单元测试

```bash
npm test                                              # 104 项 Node 单元测试（零依赖原生 / 可选 Ajv）
python -m unittest discover -s bench22_adapter -v     # 6 项 2.2 适配器单元测试（含融合版与防泄漏测试）
```
