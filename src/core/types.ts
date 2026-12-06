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

/** 载荷物理组织方式：
 * - flat：传统布局 blobs/ab/<sha256>，每个逻辑载荷一个文件（旧库格式，默认，完全兼容）；
 * - pack：内容寻址逻辑不变，多个载荷打包进自描述的“卷”文件 blobs/packs/vol-XXXXXX.pack，
 *   卷内带索引，可把大量小素材收敛到极少数正式载荷文件；GC 可对混合卷做搬运压缩。 */
export type StorageMode = 'flat' | 'pack';

/** 库容量配置（字节）。 */
export interface LibraryConfig {
  /** 历史容量：所有可见版本去重后的内容字节上限 */
  historyCapacity: number;
  /** 入库峰值：保存全过程中库内内容区（载荷 + 暂存 + 已淘汰未回收）的字节上限 */
  ingestPeak: number;
  /** 正式载荷区的物理布局；缺省视为 flat（兼容 format=1 旧库） */
  storage: StorageMode;
  /** pack 模式下单卷数据区的目标字节上限（单条载荷不拆分，超出则另起一卷） */
  packTargetBytes: number;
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

/** GC 故障注入：在打包压缩 Campaign 完成若干个卷作业后被 SIGKILL（验证续跑）。 */
export type GcFaultMode = 'none' | 'crash-mid-compact';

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
  /** 提交后内容区物理字节（blobs + packs + staging，每份副本按原始/实际字节计） */
  contentBytesAfter: number;
  /** 本次因历史容量淘汰的版本（最旧前缀，数量最小） */
  evicted: Array<Pick<VersionRecord, 'seq' | 'id' | 'message'>>;
  reusedBlobs: number;
  newBlobs: number;
  repairedBlobs: number;
  /** pack 布局下本次新写出的卷文件数（flat 布局为 0） */
  packsCreated?: number;
  /** 本次使用的物理布局 */
  storage?: StorageMode;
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
  /** 回收时被根（可见版本 + 活跃租约）保留的扁平载荷文件数 */
  keptRootedBlobs: number;
  // ---- pack 卷存储相关计数（flat 库为 0/缺省） ----
  /** 整卷无任何根条目而被删除的卷文件数 */
  removedPacks?: number;
  /** 被整卷删除的卷的物理字节（文件实际大小） */
  removedPackBytes?: number;
  /** 整卷删除所回收的逻辑载荷字节（卷索引中 entry.size 之和） */
  removedPackPayloadBytes?: number;
  /** 含存活条目与垃圾条目的混合卷被压缩重写的卷数 */
  compactedPacks?: number;
  /** 压缩搬运回收的垃圾逻辑字节（被搬运卷中的无主条目字节和） */
  compactedGarbageBytes?: number;
  /** 清理的 pack 临时/残留文件字节 */
  packTempCleanedBytes?: number;
  /** 完全由根条目构成、原样保留的卷数 */
  keptRootedPacks?: number;
  /** 被根保留的 pack 逻辑条目数 */
  keptRootedPackEntries?: number;
  /** 打包压缩 Campaign 的明细（规划/执行/续跑/峰值阻塞） */
  compaction?: CompactionReport;
}

/** 单个卷作业（整卷删除或混合卷压缩）的明细。 */
export interface CompactionJobReport {
  id: string;
  kind: 'delete-pack' | 'compact-pack';
  /** 旧卷文件名 */
  oldPack: string;
  /** 旧卷物理字节数 */
  oldPackBytes: number;
  /** 本作业回收的逻辑载荷字节（删除=整卷；压缩=其中垃圾条目） */
  reclaimPayloadBytes: number;
  /** 压缩时被搬运（新旧副本并存）的存活逻辑字节 */
  liveEntryBytes?: number;
  /** 新卷的（预计/实际）物理字节数 */
  newPackBytes?: number;
  /** 执行/规划该作业前内容区物理字节扫描值 */
  contentBeforeBytes?: number;
  /** 搬运峰值投影：contentBefore + 新卷字节（旧卷仍计入，新旧副本都在账上） */
  projectedContentBytes?: number;
  /** 作业状态（执行报告中） */
  state?: 'pending' | 'new-ready' | 'done' | 'planned';
}

export interface CompactionReport {
  /** none=无 pack 垃圾；planned=dry-run 规划；completed=本次跑完；blocked-peak=峰值余量不足挂起（日志保留，可续跑） */
  status: 'none' | 'planned' | 'completed' | 'blocked-peak';
  campaignId?: string;
  /** 本次是否从崩溃残留日志续跑 */
  resumed: boolean;
  jobsTotal: number;
  deleteJobs: number;
  compactJobs: number;
  /** 续跑前已完成的作业数（来自持久化日志） */
  jobsDoneBefore: number;
  /** 本次进程实际完成的作业数 */
  jobsCompletedThisRun: number;
  /** Campaign 全部作业计划回收的逻辑字节 */
  totalReclaimPayloadBytes: number;
  /** 本次进程实际回收的逻辑字节 */
  reclaimedBytesThisRun: number;
  /** 跨被强杀进程累计回收的逻辑字节（持久化日志累计） */
  cumulativeReclaimedBytes: number;
  /** 跨进程累计实际释放的物理字节（旧卷删除 − 新卷落盘） */
  cumulativePhysicalFreedBytes: number;
  /** 本 Campaign 生效的入库峰值上限 */
  peakLimit: number;
  /** Campaign 开始时内容区物理字节 */
  contentAtStart: number;
  /** 所有搬运步骤中出现过的最大内容区投影（含新旧副本） */
  maxProjectedContent: number;
  /** 峰值阻塞时未执行的作业 id */
  blockedJobId?: string;
  jobs: CompactionJobReport[];
  warnings?: string[];
}

export interface CheckReport {
  ok: boolean;
  blobFilesChecked: number;
  referencedFilesChecked: number;
  /** 被巡检的 pack 卷数 / 卷内逻辑条目数 */
  packFilesChecked?: number;
  packEntriesChecked?: number;
  corrupt: Array<{ kind: 'blob' | 'reference' | 'pack'; location: string; hash?: string; detail: string }>;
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
