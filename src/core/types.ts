/**
 * 快照库核心数据模型。
 *
 * 设计要点：
 * - 元数据集中在单个 library.json，通过“临时文件 + 原子 rename”发布，
 *   因此其他进程要么看到旧的完整状态，要么看到新的完整状态
 *   （新版本写入与旧版本淘汰在同一次发布中同时生效）。
 * - 载荷按 sha256 内容寻址，相同内容跨路径、跨版本只存一份。
 * - Lease（租约）记录进行中的保存/恢复所固定的内容哈希，
 *   回收（GC）必须把这些哈希视为根，即使对应版本已被淘汰。
 */

/** 一个被保存的普通文件条目（路径为库内相对 POSIX 路径）。 */
export interface FileEntry {
  /** 相对路径，使用 `/` 分隔，例如 scenes/shot01/frame_001.png */
  path: string;
  /** 原始字节的 sha256 十六进制，同时也是载荷文件名 */
  hash: string;
  /** 原始字节数（载荷按原始字节原样落盘，大小一致） */
  size: number;
}

/** 一个已提交的可见版本。 */
export interface VersionRecord {
  /** 单调递增序号，从 1 开始；淘汰后序号不复用 */
  seq: number;
  /** 随机唯一 ID */
  id: string;
  /** 保存时填写的说明 */
  message: string;
  /** ISO 时间戳 */
  createdAt: string;
  files: FileEntry[];
}

/** 淘汰审计记录（被淘汰的版本不再出现在 versions 中）。 */
export interface EvictionRecord {
  seq: number;
  versionId: string;
  message: string;
  evictedAt: string;
  reason: 'history-capacity';
}

/** 已开始恢复时固定下来的版本快照（即使该版本之后被淘汰也能读完）。 */
export interface RestorePin {
  seq: number;
  id: string;
  message: string;
  createdAt: string;
  files: FileEntry[];
}

/** 跨进程租约：保护进行中的保存/恢复仍需使用的载荷。 */
export interface Lease {
  id: string;
  kind: 'restore' | 'save';
  /** 持有该租约的进程 PID，用于崩溃后判定租约是否失效 */
  pid: number;
  createdAt: string;
  /** 该租约必须保留的全部载荷哈希 */
  blobs: string[];
  /** save 租约对应的暂存目录名（staging/<saveId>） */
  saveId?: string;
  /** restore 租约固定的完整版本清单 */
  restore?: RestorePin;
}

/** 库容量配置（字节）。 */
export interface LibraryConfig {
  /** 历史容量：所有可见版本去重后的内容字节上限 */
  historyCapacity: number;
  /** 入库峰值：保存全过程中库内内容区（载荷 + 暂存 + 已淘汰未回收）的字节上限 */
  ingestPeak: number;
}

/** library.json 的根结构。 */
export interface LibraryMeta {
  format: number;
  createdAt: string;
  config: LibraryConfig;
  nextSeq: number;
  /** 当前可见版本，按提交先后（最旧在前） */
  versions: VersionRecord[];
  /** 淘汰审计日志 */
  evictions: EvictionRecord[];
  /** 活跃租约 */
  leases: Lease[];
  lastGcAt?: string;
  lastGc?: GcReport;
}

export type FaultMode = 'none' | 'crash-mid-stage' | 'crash-before-commit';

export interface SaveOptions {
  message?: string;
  fault?: FaultMode;
}

export interface SaveReport {
  ok: true;
  seq: number;
  id: string;
  message: string;
  createdAt: string;
  fileCount: number;
  /** 本次源文件原始字节总和（含跨文件重复） */
  logicalBytes: number;
  /** 提交后所有可见版本去重内容字节 */
  dedupBytesAfter: number;
  historyCapacity: number;
  ingestPeak: number;
  /** 提交后内容区物理字节（blobs + staging，每份副本按原始字节计） */
  contentBytesAfter: number;
  /** 本次因历史容量淘汰的版本（最旧前缀，数量最小） */
  evicted: Array<Pick<VersionRecord, 'seq' | 'id' | 'message'>>;
  reusedBlobs: number;
  newBlobs: number;
  repairedBlobs: number;
}

export interface RestoreCorruptFile {
  path: string;
  hash: string;
  expectedSize: number;
  actualHash?: string;
  actualSize?: number;
  reason: 'missing' | 'hash-mismatch' | 'size-mismatch';
}

export interface RestoreReport {
  ok: true;
  seq: number;
  id: string;
  message: string;
  target: string;
  fileCount: number;
  bytes: number;
}

export interface GcReport {
  ok: true;
  dryRun: boolean;
  reapedDeadLeases: number;
  removedBlobs: number;
  removedBlobBytes: number;
  removedStagingItems: number;
  removedStagingBytes: number;
  /** 回收时被根（可见版本 + 活跃租约）保留的载荷文件数 */
  keptRootedBlobs: number;
}

export interface CheckReport {
  ok: boolean;
  blobFilesChecked: number;
  referencedFilesChecked: number;
  corrupt: Array<{ kind: 'blob' | 'reference'; location: string; hash?: string; detail: string }>;
}

// ---------------------------------------------------------------------------
// 可续跑恢复任务（大版本恢复）
// ---------------------------------------------------------------------------

/**
 * 恢复任务生命周期：
 * - active    已创建、尚未成功发布（含进程被强杀后的待续跑状态）；其固定载荷受 GC 保护；
 * - published 全部文件校验通过并已一次性发布到固定目标，结果永久保留，重试原样返回；
 * - cancelled 用户取消/中断：工作暂存已清理，GC 保护已解除（仍被其他任务引用的载荷保留）。
 */
export type RestoreTaskStatus = 'active' | 'published' | 'cancelled';

/** 任务成功结果；发布后应答丢失时，重试返回的就是这份原结果。 */
export interface RestoreTaskResult {
  ok: true;
  taskId: string;
  /** 固定版本的序号/ID/说明（启动时从当前可见列表选定，之后版本被淘汰也不变） */
  seq: number;
  id: string;
  versionMessage: string;
  /** 固定的发布目标绝对路径（续跑/重试都使用它，不接受新目标） */
  target: string;
  fileCount: number;
  bytes: number;
  publishedAt: string;
  /** 该任务累计执行次数（首次 start 为 1，每次 resume +1） */
  attempts: number;
  /** 最后一次执行中复用（已写入且重新校验通过）的文件数 */
  reusedFiles: number;
  /** 最后一次执行中从载荷新复制的文件数 */
  copiedFiles: number;
  /** 是否为“发布 rename 已完成、结果未落盘”的崩溃后采纳 */
  adoptedAfterPublishCrash?: boolean;
  /** 本次调用是否为已发布任务的幂等重放（返回原成功结果） */
  idempotentReplay?: boolean;
}

/** 任务最近一次失败的记录（损坏等；任务仍为 active，修复后续跑）。 */
export interface TaskLastError {
  code: string;
  message: string;
  at: string;
  corrupt?: RestoreCorruptFile[];
}

/**
 * 一个可跨进程、跨强杀续跑的恢复任务的持久化身份与状态。
 * 记录原子发布到 tasks/<taskId>/task.json；任务工作文件在 tasks/<taskId>/work/，
 * 每个已写入文件续跑时都会重新计算 sha256+大小，通过才复用。
 */
export interface RestoreTaskRecord {
  format: 1;
  id: string;
  status: RestoreTaskStatus;
  createdAt: string;
  updatedAt: string;
  /** 最近一次执行进程 PID（仅用于展示；任务保护不依赖该 PID 存活） */
  pid: number | null;
  attempts: number;
  /** 启动时从当前可见列表选定并固定的版本完整清单 */
  pin: RestorePin;
  /** 固定的目标目录绝对路径 */
  target: string;
  /** 任务工作暂存目录（库内，与载荷同一文件系统，便于最后原子 rename 发布） */
  workDir: string;
  /** 已写入且校验通过的相对路径（按版本清单顺序） */
  verifiedPaths: string[];
  lastRun?: { reusedFiles: number; copiedFiles: number; at: string };
  result?: RestoreTaskResult;
  publishedAt?: string;
  cancelledAt?: string;
  cancelReason?: string;
  lastError?: TaskLastError;
}

/** `task cancel` 的报告。 */
export interface TaskCancelReport {
  ok: true;
  taskId: string;
  status: 'cancelled';
  cancelledAt: string;
  /** 本次取消是否只是幂等确认（之前已取消） */
  alreadyCancelled: boolean;
  removedWorkFiles: number;
  removedWorkBytes: number;
}

/** 带稳定错误码的业务异常，CLI 据此选择退出码。 */
export class SnapshotError extends Error {
  constructor(
    public readonly code:
      | 'NOT_INITIALIZED'
      | 'BAD_ARGS'
      | 'BAD_SOURCE'
      | 'BAD_PATH'
      | 'PEAK_EXCEEDED'
      | 'HISTORY_EXCEEDED'
      | 'VERSION_NOT_FOUND'
      | 'TARGET_EXISTS'
      | 'CORRUPT_CONTENT'
      | 'LOCK_TIMEOUT'
      | 'CONFIG_INVALID'
      | 'TASK_NOT_FOUND'
      | 'TASK_STATE'
      | 'TASK_CANCELLED',
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'SnapshotError';
  }
}
