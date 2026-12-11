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

/**
 * 离线灾备登记信息（保存在主库元数据中）。
 * 备份盘本身是只追加的内容寻址存储 + 帧式日志，路径可随时离线。
 */
export interface BackupRef {
  /** 备份盘根目录（绝对路径） */
  path: string;
  /** 备份所属主库 ID（防止把 A 库的待发箱送到 B 库的备份盘） */
  libraryId: string;
  /** 基线创建时间 */
  createdAt: string;
}

/** library.json 的根结构。 */
export interface LibraryMeta {
  format: number;
  /** 主库稳定唯一 ID（随库的整个生命周期不变，用于备份配对） */
  libraryId?: string;
  createdAt: string;
  config: LibraryConfig;
  nextSeq: number;
  /** 当前可见版本，按提交先后（最旧在前） */
  versions: VersionRecord[];
  /** 淘汰审计日志 */
  evictions: EvictionRecord[];
  /** 活跃租约 */
  leases: Lease[];
  /**
   * 归档版本清单：曾经完整保存、当前已不可见，但其载荷仍保留在本库 blobs/ 中。
   * 仅由 backup recover 物化（对应备份保存点的 archived），使“后来被淘汰的版本”
   * 仍可通过 restore --archived 按原路径、原字节取回。普通运行的库该字段缺省。
   */
  archived?: VersionRecord[];
  /** 已登记的离线备份盘（最多一个；未配置灾备时为 undefined） */
  backup?: BackupRef;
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
// 离线灾备数据模型
// ---------------------------------------------------------------------------

/**
 * 一次完整保存对应的待发记录（主库 outbox/<seq>.json）。
 * 在元数据提交之前原子写入：只要库中能看到该版本，待发箱里就必有其记录，
 * 因此尚未送到备份盘的载荷会被 GC 当作根保留，不会被提前回收。
 */
export interface OutboxEntry {
  format: number;
  libraryId: string;
  kind: 'save';
  /** 本次提交分配的版本序号 */
  seq: number;
  version: VersionRecord;
  /** 提交后全部可见版本（完整清单，使任一次保存点都能独立重建列表） */
  visibleAfter: VersionRecord[];
  /** 本次被淘汰版本的完整记录（即使之后再也不可见，也能从备份恢复） */
  evicted: VersionRecord[];
  /** 本次淘汰审计条目 */
  evictions: EvictionRecord[];
  /** 提交后的下一个序号（恢复出的库据此继续编号入库） */
  nextSeqAfter: number;
  /** 提交时的容量配置快照 */
  config: LibraryConfig;
  createdAt: string;
}

/** 备份盘 journal.log 中的基线帧载荷。 */
export interface BackupBaselinePayload {
  format: number;
  frame: 'baseline';
  libraryId: string;
  createdAt: string;
  config: LibraryConfig;
  nextSeq: number;
  versions: VersionRecord[];
  evictions: EvictionRecord[];
}

/** 备份盘 journal.log 中的保存帧载荷（与待发记录同构）。 */
export interface BackupSavePayload extends Omit<OutboxEntry, 'format' | 'kind'> {
  frame: 'save';
}

/** 从备份盘回放日志得到的某个完整保存点的快照。 */
export interface BackupPoint {
  /** 该点的类型：基线或第 N 次保存 */
  kind: 'baseline' | 'save';
  /** 保存点对应的最新版本序号（基线为基线时 nextSeq-1） */
  seq: number;
  config: LibraryConfig;
  /** 该保存点时刻的可见版本列表 */
  versions: VersionRecord[];
  /** 截至该保存点、曾经完整保存过但已被淘汰的全部版本（其素材仍可恢复） */
  archived: VersionRecord[];
  evictions: EvictionRecord[];
  nextSeq: number;
  createdAt: string;
}

/** backup init 报告。 */
export interface BackupInitReport {
  ok: true;
  backupRoot: string;
  libraryId: string;
  baselineAt: string;
  baselineVersions: number;
  blobsCopied: number;
  blobBytesCopied: number;
  journalFrames: number;
}

/** backup sync 报告。 */
export interface BackupSyncReport {
  ok: true;
  backupRoot: string;
  online: boolean;
  /** 本次送出的保存帧数（完整保存次数） */
  framesShipped: number;
  /** 本次新复制到备份盘的载荷数（去重后） */
  blobsCopied: number;
  /** 本次新复制到备份盘的载荷字节（题目 2MiB 约束的计量口径） */
  blobBytesShipped: number;
  /** 追加的日志帧字节 */
  journalBytesAppended: number;
  /** 检测并截断的盘尾半次保存帧数 */
  tornFramesTruncated: number;
  /** 同步后仍积压在待发箱的保存次数（盘离线时 >0） */
  pendingOutbox: number;
  /** 备份盘上当前完整保存点序号（0 表示只有基线） */
  lastCompleteSeq: number;
}

/** backup status 报告。 */
export interface BackupStatusReport {
  ok: true;
  configured: boolean;
  backupRoot?: string;
  libraryId?: string;
  online: boolean;
  outboxPending: number;
  backupFrames?: number;
  lastCompleteSeq?: number;
  blobCount?: number;
  blobBytes?: number;
  tornFrames?: number;
}

/** backup recover 报告。 */
export interface BackupRecoverReport {
  ok: true;
  targetRoot: string;
  libraryId: string;
  /** 实际恢复到的保存点类型与序号 */
  point: { kind: 'baseline' | 'save'; seq: number };
  /** 恢复点时刻的可见版本数 */
  versions: number;
  /** 恢复点时刻已被淘汰、但素材仍随备份保留的版本数 */
  archivedVersions: number;
  nextSeq: number;
  filesRestored: number;
  bytesRestored: number;
  tornFramesIgnored: number;
  /**
   * 是否与原备份盘脱钩。恢复到“非最后保存点”（时间点恢复）时为 true：
   * 该分支继续保存会产生与盘上后续帧同序号的新帧，不能再往同一盘尾追加，
   * 因此恢复库不登记备份盘；需要灾备时应对新盘重新 backup init。
   * 恢复到最后一次完整保存（默认）时为 false，可直接接续追加。
   */
  backupDetached: boolean;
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
      | 'BACKUP_OFFLINE'
      | 'BACKUP_MISMATCH'
      | 'BACKUP_CORRUPT'
      | 'BACKUP_NOT_CONFIGURED',
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'SnapshotError';
  }
}
