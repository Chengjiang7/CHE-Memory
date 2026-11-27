# FILESTORE-FORMAT-v1｜私有数据格式及恢复协议

**机器可读结构**：`schemas/format-v1.schema.json`、`schemas/commit-v1.schema.json`。这是私有持久格式描述，未代替原 R3.1 Zod 规范。

**Owner**：第⑥组；`formatId="che.memory.file-store"`, `formatVersion=1`；所有路径都在 `<dataRoot>/memory/<instanceId>/` 下，除独立保护 `anchorPath`。

## FORMAT.json

```json
{"formatId":"che.memory.file-store","formatVersion":1,"instanceId":"memory","ledgerGeneration":1,"ownerEpoch":1}
```

## 示例事务

```text
ledger/commits/000000000000000001-<uuid>/
  manifest.json
  manifest.sha256
  records/<sha256(recordId)>-v1.json
  bodies/<sha256(recordId)>-v1.md
  effects/outbox.json
```

`manifest.json` 包含 `fileFormat`, `txId`, `sequence`, `committedAt`, `kind`, `actor`, `readSet`, `records`, `relations`, `outbox`, `policyChanges`, `deletedRefs`, `sourceBinding`, `draftId`, `receipt`, `checkpoint`, `objects[]`。`objects[]` 对所有权威 payload 文件提供 `path`, `sha256`, `length`。`manifest.sha256` 为 manifest 原始字节 SHA-256 的一行 hex（尾随 `\n`），用于校验 manifest 元数据。`staging` 是未发布目录，`commits` 的有序完整目录为权威状态。

`SourceRef.sourceId + sourceVersion`、`draftId` 和 `WorkKey` 的去重映射可从 manifest 重建；`scope` 与 `subjectId` 在 JSON Record/Relation 中保留为类型化字段；inline_text 的 MD 文件保存与请求内容逐字节一致的 UTF-8；无权威存储场景通过 source_reference_only 记引用，视为 source_bound。

## 恢复规则

1. 取得 `writer.lock`；仅在明确启动 `recoverStaleLock` 且原进程 PID 已终止的前提下处理过期锁。
2. 读取 `FORMAT.json`，不接受未知 `formatId/version`；按目录顺序要求 `sequence=previous+1`。
3. 先核验 `manifest.sha256`，再核验每个 object 文件 SHA-256；按完整提交顺序恢复 records、relations、sources、drafts、policies、deleted、outbox、checkpoint。
4. 读取独立 `anchorPath`，若 Ledger 的 `PolicyVersion/DeletionEpoch` 落后，抛 `STALE_BACKUP_POLICY_FENCE` 停止公开。
5. 把残留 `staging` 移入 `runtime/orphaned-staging`，仅作诊断，不参与权威状态；删除派生 `indexes/` 不改变任何权威版本。

Windows11/NTFS 对目录同步、rename 之后的断电耐久语义、跨机器 PID 锁的适用范围需独立确认；首版的 Writer 锁只面向单本机进程，跨多机共享存储不在本格式适用范围内。格式升级脚本和 W1 Map 状态导入工具尚未实现，升级时不得直接改写既有 `commits/`。
