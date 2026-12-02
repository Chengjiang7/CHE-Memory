// [V6 ARCH-NOTE] 认知组织子任务的结果汇总，供上层判断还有无待处理工作。需要与 runtime/task-settlement 的全局结算保持同一含义，避免部分成功被报告完成。
// One state contract for native and replay organization. Rejected operations do not settle a batch.
export function organizationSettlement(outcomes){return outcomes.some(o=>!['recorded','duplicate'].includes(o.status))?{status:'retryable',reason:'operation_rejected',outcomes}:null;}
export function organizationPending(result){return !!result&&!['idle','completed'].includes(result.status)||(result?.pendingBatches??0)>0;}
