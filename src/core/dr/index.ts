/**
 * 本地灾备（DR）子系统入口。
 *
 * 用法（CLI 见 src/cli.ts 的 `dr` 命令；端到端验证见 scripts/verify-dr.ts）：
 *
 *   createBaseline(workRoot, drStore)
 *       从工作库建立一份只读基线（完整元数据快照 + 全部载荷副本）并写入关联。
 *   emitForCommittedSave(root, entry)
 *       save 提交后的自动钩子：关联了灾备区时为该次保存追加一个批次。
 *   collectBatches(root, drStore)
 *       按提交日志补齐所有缺失批次（显式分批/补包）。
 *   pauseReceive / resumeReceive(drStore, replica?)
 *       暂停/恢复接收；暂停期间工作库的保存、淘汰、GC 不受影响。
 *   applyDrStore(drStore, { replica })
 *       用基线 + 完整连续批次重建/追赶接收端库，返回恢复到的最后完整批序号。
 *   drStatus / verifyDr(drStore)
 *       传送字节账、批次完整性与连续性巡检。
 */
export {
  createBaseline,
  loadBaseline,
  readDrLink,
  verifyBaseline,
  workBlobPath,
  fileExists,
} from './baseline.js';
export {
  emitCommitBatch,
  emitForCommittedSave,
  collectBatches,
} from './batches.js';
export {
  applyDrStore,
  pauseReceive,
  resumeReceive,
  isReceivePaused,
  readPauseMarker,
  REPLICA_PAUSE_FILE,
} from './receiver.js';
export { drStatus, verifyDr } from './status.js';
export {
  drPaths,
  batchFileName,
  parseFinalBatchName,
  writeBatchPackage,
  inspectBatchFile,
  extractBatchPayloads,
  enumerateBatches,
  listPartialBatchTemps,
  writeJsonAtomic,
  DrBatchFormatError,
  DR_LINK_FILE,
} from './format.js';
export type {
  DrPaths,
  InspectedBatch,
  BatchPayloadSource,
  WrittenBatch,
} from './format.js';
export type { CreateBaselineReport } from './baseline.js';
export type { CollectReport, EmitBatchOptions } from './batches.js';
export type { ApplyDrOptions, ApplyDrResult, DrVersionSummary, IncompleteBatchInfo } from './receiver.js';
export type { DrStatusReport, DrBatchStatus, DrVerifyReport } from './status.js';
