# FILESTORE FORMAT v2（私有格式，兼容读取 v1）

机器可读：`schemas/commit-v2.schema.json`（v1 schema 保持原样不改）。

## FORMAT.json

```json
{"formatId":"che.memory.file-store","formatVersion":2,"instanceId":"memory","ledgerGeneration":1,"ownerEpoch":1,
 "upgradeHistory":[{"from":1,"to":2,"at":"…","commitsRewritten":false}]}
```

v1 目录打开时只用 temp+rename 改写本文件（`upgradeHistory` 留痕），提交字节不变（FST-20 校验每个提交文件 SHA 前后一致）。未知 `formatId/formatVersion/instanceId` → `FORMAT_INCOMPATIBLE`，不写任何文件。

## 代次

- 第 1 代：`ledger/commits/`（P3 布局）。
- 第 N≥2 代：`ledger/generations/<000N>/commits/`，由 `ledger/CURRENT.json` `{generation, commitsDir, previous, requestId, switchedAt}` 选择。仅物理清除（删除/保留期）会产生新代次。
- 序号与 txId 跨代保留；`<seq>-<txId>` 目录名不变。

## 提交（v2 = v1 字段的超集）

```text
<seq18>-<txId>/
  manifest.json  manifest.sha256
  records/<sha256(id)>-v<n>.json     bodies/<sha256(id)>-v<n>.md
  relations/…   definitions/…   projections/<sha256(projectionId)>.json
  effects/outbox.json  effects/tombstones.json  effects/checkpoint.json  effects/activations.json  effects/observations.json
```

manifest v2 在 v1 字段（`fileFormat,txId,sequence,committedAt,kind,actor,readSet,records,relations,definitions,activations,outbox,policyChanges,deletedRefs,sourceBinding,draftId,draftDigest,receipt,checkpoint,objects`）之外可选：
- `agentResult` 与结构化草案在同一提交中发布，记录来源版本和处理片段。
- `agentReview` 记录候选采纳、纠正或晋升决议。旧提交按原字段读取。

| 字段 | 含义 |
|---|---|
| `revisions[{ref,kind,supersedes?}]` | `create/correct/change/conflict`；v1 记录按 `change` 解释（P3 原行为） |
| `projections[{projectionId,path}]` | 显式投影清单（v1 由 `projections/` 路径发现） |
| `deletions[…]` | 删除屏障：`requestId, subjectId, scopeIds, target, mode, recordIds, relationIds, sourceKeys, physicalKeys, deletionEpoch, externalRemaining` |
| `purgeCompletions[{requestId,status,completed,remaining,generation}]` | 清除完成回执 |
| `retentionPurges[{ref,reason,requestId}]` | 保留期到期的自有媒体原件 |
| `settings` | 例：`{strictPredicates:true}` |
| `owner` | `{state: active|frozen|exported|finalized, migrationId, ownerEpoch, importedFrom?}` |
| `rewrittenFrom{generation,manifestSha256,fileFormat}` / `purged[{path,requestId,reason,bodyRef?}]` | 压缩重写的来源与被移除对象（只记路径与原因，不记被删内容或其 hash） |

`policyChanges` 新条目带 `subjectId`、`authorizationEpoch`；v1 条目无 `subjectId` 时按同提交的 sourceBinding 或唯一持有者推断，否则作为该 scopeId 的遗留通配项。

`sourceBinding` 新增：`sourceUtcOffsetMinutes, sourceTimePrecision, sourceEventAnchor, mediaType, availability, intent`；`receivedAt` 取提交时刻。

## 恢复协议

1. 取 `writer.lock`（O_EXCL；同主机死 pid 可回收）。
2. 读 FORMAT（必要时 v1→v2）；清理 `*.building` 与非当前代目录（完成被中断的切换）。
3. 按序号逐个校验 `manifest.sha256` → manifest 格式与连续序号 → 每个对象 SHA，失败给出 `seq/file`。
4. 单一 `applyCommit` 折叠（运行时提交使用同一函数）。
5. 对照独立 fence（v2 按 `(subjectId,scopeId)`；读 v1）：账本落后 → `STALE_BACKUP_POLICY_FENCE`；账本领先 → 推进 fence。
6. staging 残留移入 `runtime/orphaned-staging`；打开派生索引并追平；恢复 Dreaming 租约；续做未完成清除。

## 独立 fence

`policy-anchor/fence.json`：`{"schema":"che.memory.policy-fence/v2","policies":[{subjectId,scopeId,policyVersion,authorizationEpoch,deletionEpoch}]}`。屏障提交耐久后推进；崩溃在中间时下次打开补推进。

## 索引（派生）

`indexes/lexical/CURRENT.json → <generation>/meta.json + p-<sha(partition)>.json`；`meta` 记录 tokenizer（`che-tok-cjk-bigram-v1`）、BM25 参数、watermark、ledgerGeneration 与每个分区文件 SHA。任一不符即丢弃重建。
