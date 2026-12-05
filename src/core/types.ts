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
  /** restore 租约：计划发布的目标目录绝对路径（库外，用于崩溃半成品归属判定） */
  target?: string;
  /** restore 租约：目标同级的恢复临时目录绝对路径（GC 据此识别可回收半成品） */
  tmpDir?: string;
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

export type FaultMode =
  | 'none'
  | 'crash-mid-stage'
  | 'crash-before-commit'
  | 'crash-restore-before-publish'
  | 'crash-restore-after-publish';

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
  /** 清理的崩溃恢复半成品：恢复临时目录数（仅归属到死 restore 租约） */
  removedRestoreTmp: number;
  /** 被清理的恢复临时目录字节数 */
  removedRestoreTmpBytes: number;
  /** 清理的失效目标仲裁锁（claim lock，持有者进程已死）个数 */
  removedRestoreClaimLocks: number;
  /** 归属不明而保守保留的同名恢复半成品数量（无对应租约记录） */
  keptUnknownRestoreArtifacts: number;
}

export interface CheckReport {
  ok: boolean;
  blobFilesChecked: number;
  referencedFilesChecked: number;
  corrupt: Array<{ kind: 'blob' | 'reference'; location: string; hash?: string; detail: string }>;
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
      | 'CONFIG_INVALID',
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'SnapshotError';
  }
}
