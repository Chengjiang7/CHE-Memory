# 运行与数据维护

## 数据目录

```text
<home>/
  profile.json
  sources/
  policy-anchor/fence.json
  data/
    .memory-control/<instance-hash>/
      owner-fence.json
      writer.lock
      restore.json
    memory/<instanceId>/
      FORMAT.json
      ledger/commits/
      ledger/CURRENT.json
      ledger/generations/
      indexes/lexical/
      indexes/vectors/
      runtime/
```

活动 Ledger 和 FORMAT 保存数据权威。policy fence 与 owner fence 保存独立的恢复与授权状态。Writer 锁位于实例目录外，实例恢复切换期间保持锁定。restore journal 仅在恢复操作期间存在。

索引由已提交记录派生。BM25 可用 `rebuild-index` 重建，向量可用 `index vectors` 重建。`runtime/backups.json` 记录已登记的备份位置。将 Profile 与数据目录放在当前系统用户的私有目录中。

## 备份和迁移

`backup` 复制当前 Ledger 与 FORMAT，并逐文件封存哈希。完整保管还包括 Profile、最新 policy fence 和最新 owner fence。保管 Fence 时使用独立于普通 Ledger 快照的位置。

同一实例恢复前使用 `verify-backup --from <目录>` 查看封存结果。目标已有实例时使用 `restore --from <目录> --replace`。恢复过程先取得稳定锁，并按对应栅栏检查备份的权威版本。

主体转移使用 `export --out <目录>`，在新位置创建 `init --import-only` Profile，然后执行 `import --from <导出目录>`。发布实例时保持旧 Owner 导出冻结状态。

## 整理与历史清理

每 Scope 的 L1 自动整理使用历史逻辑时间 **6.5 天**、未整理原文字节 **184 KiB**。任一阈值触发整理。一次调用最多推进四个分页事务，积压进度由 Ledger 保存，下一轮摄取或 `maintain --auto` 继续推进。升级旧实例时 L1 会重扫旧断点范围。

`clean-original` 清理活动实例中的原件、直接依附的普通关系与可重建衍生索引，保留已形成的结构化记忆及轻量来源标识。该操作会推进恢复栅栏，早于清理的备份由此成为历史快照。已有备份文件保留，由使用者独立管理。自然遗忘依靠召回排序和上下文预算。

## Windows 持久化

文件写入完成后执行同步，再使用同卷原子改名发布。Windows 共享冲突使用有界重试。目录同步依赖宿主系统对目录句柄的支持。Profile 目录的访问权限由当前 Windows 用户目录和 ACL 管理。
