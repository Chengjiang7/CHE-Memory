# CHE-Memory — 中文陪伴记忆挑战赛 2.2 参赛仓库 (`v2.7.1`)

本仓库包含 **CHE-Memory** 核心记忆插件源码（`packages/`）与面向 [chat-memory-benchmark 2.2](https://github.com/Ornn8/chat-memory-benchmark/tree/main/benchmark-2.2) 的官方适配器（`bench22_adapter/`）。

## 使用的网关模型清单（`prices-2.2.0`）

所有模型调用严格通过官方计量网关 `OPENAI_BASE_URL` 发出，无任何外部网络请求，无人物特化提示词或硬编码词表：
- `qwen3.7-text-embedding`（2560 维，按 10 轮对齐批处理）
- `qwen3.7-text-rerank`（BM25 + 向量 RRF Top-32 重排至 Top-16）
- `deepseek-v4.1-flash`（`temperature=0`，关闭 thinking，原话筛选与自然闲聊克制门控）

## 评测方接入方式

```python
from bench22_adapter import CheMemory22
REGISTRY["che-memory"] = CheMemory22
```

已完整实现 `bench22.systems.System` 协议：`ingest(turn)`、`retrieve(question, now, cutoff_turn, item_id=None)`（严格只读）、`mark()`、`begin_tail()`、`rewind(token)`。

## 本地运行官方 2.2 开发集与泄漏哨兵

```bash
pip install -r requirements.txt

# 1) 启动官方计量网关（另开终端）
export DASHSCOPE_API_KEY="你的百炼密钥"
export BENCH22_DEEPSEEK_KEY_FILE="/path/to/deepseek.key"
python -m bench22.gateway --port 18877

# 2) 运行 2.2 开发集（短/长对话）
export OPENAI_BASE_URL="http://127.0.0.1:18877/v1"
python bench22_adapter/run_bench22.py --harness /path/to/benchmark-2.2/harness \
  runner --release /path/to/benchmark-2.2/dataset --system che-memory --split dev --run dev-r1

# 3) 运行泄漏哨兵
python bench22_adapter/run_bench22.py --harness /path/to/benchmark-2.2/harness \
  runner --release /path/to/benchmark-2.2/dataset --system che-memory --split dev --run dev-r1 --sentinel

# 4) 运行 2.2 自然用记忆榜
python bench22_adapter/run_bench22.py --harness /path/to/benchmark-2.2/harness \
  natural run --release /path/to/benchmark-2.2/dataset --natural /path/to/benchmark-2.2/dataset/natural \
  --system che-memory --split dev --run dev-nat-r1
```

## 离线自检

```bash
python bench22_adapter/test_adapter.py   # 2.2 适配器单元测试（3 项）
npm test                                 # CHE-Memory 核心单元测试（61 项）
```

## License

[MIT](LICENSE)
