# Lite 1.0 交付与验收

基线：CHE-Memory-R6-stage2。独立分支，不改写 Pro。保留 D-STORAGE-01 与自然遗忘决议；保留多跳图检索、长期指令抽取和单模型 Dreaming。主要改动为原生执行器、精确向量后端、仅可选 Ajv、默认 lazy 摘要、普通检索短路径、Benchmark 数据与运行包分离。

## 验收

Node v22.16.0 / Linux。原生及 Ajv 路线分别 32 core + 71 standalone = 103 个 Node 用例全部通过；Python 适配器各 4 项通过。继承的 ST-48 预生成摘要用例显式开启 disk 模式，另增 Lite 版本识别及 lazy/restart 用例。USearch 旧测试改为验证 Lite 精确后端边界。Ajv 使用用户上传的真实包；lockfile 离线校验通过，没有联网重新安装。实际日志见本目录。

## 规模对照

同一 Lite 工程、无外部模型、500 条合成消息、20 次精确关键词查询，两次独立运行。lazy: 2512 文件 / 3,079,211 字节 / 导入 6548ms / 84 MiB 峰值采样 RSS / 20/20 命中 / 查询均值 8ms；disk: 3012 文件 / 3,256,991 字节 / 7128ms / 85 MiB / 20/20 / 7ms。默认 lazy 减少 500 文件（16.6%），存储字节减少约 5.5%，该次导入约快 8.1%。重启 lazy 275ms、disk 229ms；单次合成对照，不是严格统计性能结论，不是长期语义记忆评测。数据在 lite-scale-comparison.json。

## 尚未完成

- 分段 Ledger、冷热分离、实体消歧、精确 tokenizer 等 R6 后续优化未在 Lite 1.0 实装。Ledger 文件仍按既有提交布局增长。
- 未做真实模型 API、100 题编码专项集、714 题全量记忆评测、Windows 实机或长期并发压力验收。未训练模型、未修改 Prompt v4 的认知语义、未证明与 Pro 的质量等价。未全面验证跨版数据迁移与完整 CHE Host 集成。
- 两个版本当前是独立源包，尚未重构为共用 monorepo；契约与物理格式保持，后续可共享核心。当前设计决策：Lite 以低依赖和少写盘为优先，保留深度认知的按需能力，而不是删去记忆功能。
- 已采用 MIT License（见根目录 `LICENSE` 与 `package.json`）。现有 Benchmark 数据来源的许可需在公开分发前审核。
