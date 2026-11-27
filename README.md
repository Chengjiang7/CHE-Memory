# CHE-Memory (`v2.7.1`)

零外部 npm 依赖、单进程纯 Node.js ESM（`Node >= 22`）、严格遵循 `D-STORAGE-01` 纯文件权威存储的本地 Agentic Memory 插件。

## 核心能力（三层七模块 M01–M07）

- **M01 / M07 纯文件权威内核与接口**：不可变 Ledger、原子文件事务、版本冲突校验、崩溃恢复、Scope 权限隔离与 `openMemoryPlugin` SDK / `che-memory` CLI。
- **M02 运行时**：`StateGraph` 多轮检索状态图（含 `FileCheckpointer` 候选持久化断点恢复与 `tokenBudget` 约束）、`FileTaskQueue` 可重试后台任务队列、`PromptRegistry` 通用提示词注册表。
- **M03 / M04 编码与整合**：结构化抽取、跨批 Dreaming 合并与 `supersedes` 旧证据继承、主体印象（Peer Card / Mental Model / Self Block）精确出处绑定。
- **M05 / M06 混合检索与渐进还原**：BM25 + 追加式 NDJSON 向量 + 关系图 + 0-LLM 时间/日程锚点（7,000+ 轮增量缓存），支持 L0/L1/L2 分层输出。

## 快速开始

```js
import { openMemoryPlugin } from 'che-memory';

const memory = await openMemoryPlugin('./profile.json');
await memory.capture({ key: 'turn/1/user', text: '明天上午约好去复查。', speakerId: 'user-1', scopeId: 'main' });
await memory.flushPending();
const result = await memory.retrieve({ question: '明天有什么安排？', now: new Date().toISOString(), scopeId: 'main', level: 'L1' });
console.log(result.snippets);
await memory.close();
```

## CLI 与自检

```bash
# 运行全部 61 项核心与插件单元测试
npm test

# 查看 CLI 用法
npm run cli -- --help
```

完整类型定义见 `packages/memory-standalone/types/index.d.ts`，格式规范见 `docs/`。

## License

[MIT](LICENSE)
