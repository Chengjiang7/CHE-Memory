# CHE-Memory V6 · Benchmark 2.2

参赛快照来自 **V6 Phase 5 Optimization Continued**。正式入口是 `che-memory-v6`，调用 V6 本体的 Session、记忆形成和 Champion 检索。快照包含产品源码和比赛适配器；历史、题库和判分由官方 harness 提供，不随参赛快照分发。代码许可证为 MIT。

## 评测入口

需要 **Node.js 22+、Python 3.10+、NumPy 1.24+**，以及 [官方 Bench 2.2 harness](https://github.com/Ornn8/chat-memory-benchmark/tree/main/benchmark-2.2/harness) 的独立检出。评测环境预装 Python 依赖即可；参赛入口使用原生校验，不需要安装 npm 依赖或提供供应商密钥。

从本仓库根目录运行。下例是公开开发集，将路径改成评测机的实际位置，网关由评测方提供。

```bash
BENCH22=/path/to/chat-memory-benchmark/benchmark-2.2
export OPENAI_BASE_URL=http://127.0.0.1:18877/v1

# 短对话与长对话
python -m bench22_adapter.run_bench22 --harness "$BENCH22/harness" runner \
  --release "$BENCH22/dataset" --system che-memory-v6 --split dev --run che-v6-dev

# 自然用记忆榜
python -m bench22_adapter.run_bench22 --harness "$BENCH22/harness" natural run \
  --release "$BENCH22/dataset" --natural "$BENCH22/dataset/natural" \
  --system che-memory-v6 --split dev --run che-v6-dev-natural
```

封存跑由主办方将 `--split dev` 换为 `--split sealed`。若评测方已有自己的入口，可直接导入 `bench22_adapter.product_system.CheMemoryV6`，以官方 `Gateway` 实例构造适配器。评测程序只需逐轮传入历史；自然榜的临时对话在 `rewind` 时丢弃。产品按探针的时间读取已经喂入的历史。评测时间回拨但历史仍全部可见时复用原会话；有历史变得不可见时重新构建。当前问题和答题结果不会写回持久记忆。

## 模型清单

| 用途 | 模型 | 参数 |
|---|---|---|
| 记忆形成、检索筛选 | `deepseek-v4.1-flash` | `temperature=0`，关闭 thinking |
| 向量 | `qwen3.7-text-embedding` | 2560 维，最多 10 条一批 |
| 重排 | `qwen3.7-text-rerank` | 官方网关默认配置 |

产品子进程只通过本地桥接进程发模型请求；桥接将请求交给官方网关计费，无其他供应商入口。答题和判分模型由评测方统一配置，不由参赛系统调用。

## 离线安装检查

在 Bash 中：

```bash
PYTHONPATH="$BENCH22/harness" python -m unittest bench22_adapter.test_official -v
```

在 PowerShell 中：

```powershell
$env:PYTHONPATH = 'C:\path\to\benchmark-2.2\harness'
python -m unittest bench22_adapter.test_official -v
```

该检查以合成历史和本机模拟网关测试官方接口，不调用付费服务。
