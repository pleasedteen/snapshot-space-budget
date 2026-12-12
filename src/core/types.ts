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
 * 提交日志条目：每一次成功保存对应一条，完整保留该次提交写入的版本记录
 * 与同一次原子发布产生的全部淘汰审计记录。
 *
 * 它是本地灾备“每保存一批”的权威来源：即使版本之后被历史容量淘汰、
 * 载荷被 GC 回收，灾备批次仍可凭此精确重建该批的清单与淘汰结果。
 */
export interface CommitJournalEntry {
  seq: number;
  version: VersionRecord;
  evictions: EvictionRecord[];
  committedAt: string;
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
  /** 只追加的提交日志（灾备分批的权威来源；旧库可能没有该字段） */
  commits?: CommitJournalEntry[];
  lastGcAt?: string;
  lastGc?: GcReport;
}

// ---------------------------------------------------------------------------
// 本地灾备（DR）数据模型
//
// 灾备区（dr store）独立于工作库，布局：
//   <store>/dr.json                     灾备区描述符
//   <store>/baseline/baseline.json      只读基线清单（含基线时刻完整元数据快照）
//   <store>/baseline/blobs/ab/<hash>    基线载荷（整树只读）
//   <store>/batches/000001-<batchId>.batch   每批一个不可变容器（一次保存 = 一批）
//   <store>/state/receive-paused.json    接收暂停标记
// 工作库根目录下的 dr-link.json 记录它与灾备区的关联（保存提交后自动追加批次）。
// ---------------------------------------------------------------------------

/** 工作库侧的灾备关联文件 <root>/dr-link.json。 */
export interface DrLink {
  format: 'snapshot-dr-link';
  version: 1;
  /** 灾备区绝对路径 */
  store: string;
  storeId: string;
  baselineId: string;
  /** 基线覆盖到的提交序号（含） */
  baselineSeq: number;
  linkedAt: string;
}

/** 灾备区描述符 <store>/dr.json。 */
export interface DrStoreDescriptor {
  format: 'snapshot-dr-store';
  version: 1;
  storeId: string;
  createdAt: string;
  baselineId: string;
  baselineSeq: number;
  /** 创建基线时的工作库绝对路径（仅审计用，恢复时不依赖） */
  sourceRoot?: string;
}

/** 只读基线清单。 */
export interface DrBaselineManifest {
  format: 'snapshot-dr-baseline';
  version: 1;
  baselineId: string;
  createdAt: string;
  sourceRoot?: string;
  /** 基线包含的最后一个提交序号 */
  baselineSeq: number;
  config: LibraryConfig;
  /** 基线时刻的完整元数据快照（租约已清空） */
  meta: LibraryMeta;
  blobs: Array<{ hash: string; size: number }>;
  blobCount: number;
  blobBytes: number;
  /** 基线文件/目录已被置为只读（工具也拒绝改写基线） */
  readOnly: boolean;
}

/** 批次清单中内嵌载荷条目（字节直接跟在容器头之后）。 */
export interface DrBatchPayloadRef {
  hash: string;
  size: number;
}

/** 一个保存批次的清单（容器头 JSON）。 */
export interface DrBatchManifest {
  format: 'snapshot-dr-batch';
  version: 1;
  batchId: string;
  /** 对应提交序号；批次严格按 seq 连续应用 */
  seq: number;
  createdAt: string;
  /** 本次提交的完整版本记录与同批淘汰审计（恢复后列表/淘汰据此一致） */
  commit: {
    version: VersionRecord;
    evictions: EvictionRecord[];
  };
  /** 本容器内嵌的载荷（按容器内字节顺序）；版本引用的其余哈希由基线/前序批提供 */
  payloads: DrBatchPayloadRef[];
}

/** 保存命令回显的灾备批次结果（挂载在 SaveReport.dr 上）。 */
export type DrSaveReport =
  | {
      ok: true;
      store: string;
      batchId: string;
      seq: number;
      batchFile: string;
      /** 批次容器文件实际字节数（含清单/帧/校验尾），即该批传送量 */
      packageBytes: number;
      /** 内嵌载荷原始字节合计 */
      payloadBytes: number;
      /** 清单 JSON 字节数 */
      manifestBytes: number;
      embeddedBlobs: number;
      /** 版本引用中已由基线/前序批覆盖、本批不再传送的哈希数 */
      reusedFromMaterial: number;
    }
  | { ok: false; store?: string; error: string };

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
  /** 若本库关联了灾备区，本次提交自动产出的批次结果 */
  dr?: DrSaveReport;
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
      | 'DR_BASELINE_EXISTS'
      | 'DR_NOT_READY'
      | 'DR_BATCH_INVALID'
      | 'DR_IO',
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'SnapshotError';
  }
}
