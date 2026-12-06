/**
 * pack 卷的回收与压缩 Campaign。
 *
 * 背景：pack 布局把多个逻辑载荷装进不可变卷文件。GC 的根集合（可见版本 ∪ 活跃租约
 * 固定的哈希）分类后，每个卷有三种命运：
 *  1. 全部条目都是根 → 原样保留；
 *  2. 没有任何根条目（整卷垃圾）→ 直接删除整卷，立即释放物理空间；
 *  3. 部分根、部分垃圾（混合卷）→ 把存活条目搬运到一个新卷（新卷完整落盘并校验），
 *     再删除旧卷，等价于对卷做压缩，回收散布在卷内的垃圾字节。
 *
 * 峰值纪律（题目核心）：
 * - 每次搬运前重新扫描内容区，投影 = 当前内容区物理字节（旧卷仍在账上）+ 新卷精确字节
 *   （搬运中的新副本）；新旧副本同时计入 ingestPeak；投影超限则本作业挂起、保留日志，
 *   等余量变化（如先删整卷垃圾或调大峰值）后续跑。
 * - Campaign 计划与每个作业的进度原子写入 <root>/gc/compaction-journal.json；
 *   进程被 SIGKILL 后重开的 gc 读取日志续跑，累计回收字节跨进程累加，直到全部完成。
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePaths } from './library.js';
import { scanContent } from './capacity.js';
import { nowIso, randomId } from './fs-util.js';
import {
  deletePackFile,
  nextPackSeq,
  packFileSizeFor,
  readPackIndex,
  writePackFromRanges,
} from './pack-store.js';
import type { PackEntry, PackScanInfo } from './pack-store.js';
import type { CompactionJobReport, CompactionReport, GcFaultMode, LibraryMeta } from './types.js';

const JOURNAL_VERSION = 1;

// ---------------------------------------------------------------------------
// 持久化日志结构
// ---------------------------------------------------------------------------

interface JournalJob {
  id: string;
  kind: 'delete-pack' | 'compact-pack';
  oldName: string;
  oldPath: string;
  oldSeq: number;
  oldSize: number;
  /** 本作业回收的逻辑载荷字节（删除=整卷条目；压缩=其中垃圾条目） */
  reclaimPayloadBytes: number;
  /** compact：需要搬运的存活条目（偏移指向旧卷） */
  liveEntries?: PackEntry[];
  liveEntryBytes?: number;
  newName?: string;
  newSeq?: number;
  newSize?: number;
  state: 'pending' | 'new-ready' | 'done';
  reclaimedPhysicalBytes?: number;
}

interface CompactionJournal {
  version: number;
  campaignId: string;
  createdAt: string;
  peakLimit: number;
  startContentBytes: number;
  jobs: JournalJob[];
  cumulativeReclaimPayloadBytes: number;
  cumulativePhysicalFreedBytes: number;
  status: 'running' | 'completed';
  blockedJobId?: string;
}

export interface PackGcOptions {
  dryRun: boolean;
  fault?: GcFaultMode;
  faultAfterJobs?: number;
}

export interface PackGcOutcome {
  removedPacks: number;
  removedPackBytes: number;
  removedPackPayloadBytes: number;
  compactedPacks: number;
  compactedGarbageBytes: number;
  packTempCleanedBytes: number;
  keptRootedPacks: number;
  keptRootedPackEntries: number;
  compaction: CompactionReport;
}

// ---------------------------------------------------------------------------
// 日志读写
// ---------------------------------------------------------------------------

function writeJournalAtomic(journalFile: string, journal: CompactionJournal): void {
  mkdirSync(join(journalFile, '..'), { recursive: true });
  const tmp = `${journalFile}.tmp-${process.pid}-${randomId('j-')}`;
  writeFileSync(tmp, JSON.stringify(journal, null, 2), 'utf8');
  renameSync(tmp, journalFile);
}

function readJournal(journalFile: string): CompactionJournal | null {
  try {
    const j = JSON.parse(readFileSync(journalFile, 'utf8')) as CompactionJournal;
    if (j.version !== JOURNAL_VERSION || !Array.isArray(j.jobs)) return null;
    return j;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 计划
// ---------------------------------------------------------------------------

interface PlannedJob {
  kind: 'delete-pack' | 'compact-pack';
  pack: PackScanInfo;
  reclaimPayloadBytes: number;
  liveEntries: PackEntry[];
  garbageBytes: number;
}

function planJobs(scanPacks: PackScanInfo[], roots: Set<string>): { jobs: PlannedJob[]; warnings: string[]; keptPacks: number; keptEntries: number } {
  const jobs: PlannedJob[] = [];
  const warnings: string[] = [];
  let keptPacks = 0;
  let keptEntries = 0;

  for (const pk of scanPacks) {
    if (!pk.index) {
      warnings.push(`卷 ${pk.name} 索引无法解析，GC 不处理该卷: ${pk.indexError ?? 'unknown'}`);
      continue;
    }
    const entries = pk.index.entries;
    const rooted = entries.filter((e) => roots.has(e.hash));
    const garbage = entries.filter((e) => !roots.has(e.hash));
    if (garbage.length === 0) {
      keptPacks++;
      keptEntries += entries.length;
      continue;
    }
    const garbageBytes = garbage.reduce((s, e) => s + e.size, 0);
    if (rooted.length === 0) {
      jobs.push({ kind: 'delete-pack', pack: pk, reclaimPayloadBytes: garbageBytes, liveEntries: [], garbageBytes });
    } else {
      jobs.push({
        kind: 'compact-pack',
        pack: pk,
        reclaimPayloadBytes: garbageBytes,
        liveEntries: rooted,
        garbageBytes,
      });
    }
  }

  // 先整卷删除（立即释放），再压缩混合卷（顺序按卷序号，确定性）
  jobs.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'delete-pack' ? -1 : 1;
    return a.pack.seq - b.pack.seq;
  });
  return { jobs, warnings, keptPacks, keptEntries };
}

function jobReportFromJournal(j: JournalJob, state?: CompactionJobReport['state']): CompactionJobReport {
  return {
    id: j.id,
    kind: j.kind,
    oldPack: j.oldName,
    oldPackBytes: j.oldSize,
    reclaimPayloadBytes: j.reclaimPayloadBytes,
    ...(j.liveEntryBytes !== undefined ? { liveEntryBytes: j.liveEntryBytes } : {}),
    ...(j.newSize !== undefined ? { newPackBytes: j.newSize } : {}),
    state: state ?? j.state,
  };
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

export function runPackGc(root: string, meta: LibraryMeta, roots: Set<string>, options: PackGcOptions): PackGcOutcome {
  const p = resolvePaths(root);
  const peakLimit = meta.config.ingestPeak;

  // 清理 packs 目录下的崩溃残留临时文件（只删超过 5s 的，避免误伤正在写入的卷）
  let packTempCleanedBytes = 0;
  if (!options.dryRun) {
    packTempCleanedBytes = cleanStalePackTemps(p.packsDir, Date.now());
  }

  const scan = scanContent(root);
  const { jobs: planned, warnings, keptPacks, keptEntries } = planJobs(scan.packs, roots);

  const totalReclaim = planned.reduce((s, j) => s + j.reclaimPayloadBytes, 0);

  // ---- dry-run：只出计划与峰值投影，不写日志、不删任何东西 ----
  if (options.dryRun) {
    const reports: CompactionJobReport[] = [];
    let content = scan.contentTotal;
    let maxProjected = content;
    for (const j of planned) {
      if (j.kind === 'delete-pack') {
        reports.push({
          id: `plan-${j.pack.name}`,
          kind: 'delete-pack',
          oldPack: j.pack.name,
          oldPackBytes: j.pack.size,
          reclaimPayloadBytes: j.reclaimPayloadBytes,
          contentBeforeBytes: content,
          projectedContentBytes: content,
          state: 'planned',
        });
        content -= j.pack.size;
      } else {
        const newSize = packFileSizeFor(j.liveEntries.map((e) => e.size));
        const projected = content + newSize; // 旧卷仍在 content 中，新卷副本叠加
        maxProjected = Math.max(maxProjected, projected);
        reports.push({
          id: `plan-${j.pack.name}`,
          kind: 'compact-pack',
          oldPack: j.pack.name,
          oldPackBytes: j.pack.size,
          reclaimPayloadBytes: j.reclaimPayloadBytes,
          liveEntryBytes: j.liveEntries.reduce((s, e) => s + e.size, 0),
          newPackBytes: newSize,
          contentBeforeBytes: content,
          projectedContentBytes: projected,
          state: 'planned',
        });
        content = content - j.pack.size + newSize;
      }
    }
    const deleteJobs = planned.filter((j) => j.kind === 'delete-pack').length;
    const compactJobs = planned.length - deleteJobs;
    return {
      removedPacks: deleteJobs,
      removedPackBytes: planned.filter((j) => j.kind === 'delete-pack').reduce((s, j) => s + j.pack.size, 0),
      removedPackPayloadBytes: planned.filter((j) => j.kind === 'delete-pack').reduce((s, j) => s + j.reclaimPayloadBytes, 0),
      compactedPacks: compactJobs,
      compactedGarbageBytes: planned.filter((j) => j.kind === 'compact-pack').reduce((s, j) => s + j.reclaimPayloadBytes, 0),
      packTempCleanedBytes: 0,
      keptRootedPacks: keptPacks,
      keptRootedPackEntries: keptEntries,
      compaction: {
        status: planned.length === 0 ? 'none' : 'planned',
        resumed: false,
        jobsTotal: planned.length,
        deleteJobs,
        compactJobs,
        jobsDoneBefore: 0,
        jobsCompletedThisRun: 0,
        totalReclaimPayloadBytes: totalReclaim,
        reclaimedBytesThisRun: 0,
        cumulativeReclaimedBytes: 0,
        cumulativePhysicalFreedBytes: 0,
        peakLimit,
        contentAtStart: scan.contentTotal,
        maxProjectedContent: maxProjected,
        jobs: reports,
        ...(warnings.length ? { warnings } : {}),
      },
    };
  }

  // ---- 正式执行：加载崩溃残留日志或新建 Campaign ----
  let journal = readJournal(p.journalFile);
  let resumed = false;
  let jobsDoneBefore = 0;
  if (journal && journal.status === 'completed') {
    try {
      rmSync(p.journalFile, { force: true });
    } catch {
      /* ignore */
    }
    journal = null;
  }
  if (journal) {
    resumed = true;
    jobsDoneBefore = journal.jobs.filter((j) => j.state === 'done').length;
  } else if (planned.length > 0) {
    journal = {
      version: JOURNAL_VERSION,
      campaignId: `camp-${randomId()}`,
      createdAt: nowIso(),
      peakLimit,
      startContentBytes: scan.contentTotal,
      jobs: planned.map((j, idx) => ({
        id: `job-${String(idx + 1).padStart(3, '0')}-${j.pack.name}`,
        kind: j.kind,
        oldName: j.pack.name,
        oldPath: j.pack.path,
        oldSeq: j.pack.seq,
        oldSize: j.pack.size,
        reclaimPayloadBytes: j.reclaimPayloadBytes,
        ...(j.kind === 'compact-pack'
          ? { liveEntries: j.liveEntries.map((e) => ({ ...e })), liveEntryBytes: j.liveEntries.reduce((s, e) => s + e.size, 0) }
          : {}),
        state: 'pending' as const,
      })),
      cumulativeReclaimPayloadBytes: 0,
      cumulativePhysicalFreedBytes: 0,
      status: 'running',
    };
    writeJournalAtomic(p.journalFile, journal);
  }

  // 没有任何 pack 垃圾且无残留日志：无需压缩
  if (!journal) {
    return {
      removedPacks: 0,
      removedPackBytes: 0,
      removedPackPayloadBytes: 0,
      compactedPacks: 0,
      compactedGarbageBytes: 0,
      packTempCleanedBytes,
      keptRootedPacks: keptPacks,
      keptRootedPackEntries: keptEntries,
      compaction: {
        status: 'none',
        resumed: false,
        jobsTotal: 0,
        deleteJobs: 0,
        compactJobs: 0,
        jobsDoneBefore: 0,
        jobsCompletedThisRun: 0,
        totalReclaimPayloadBytes: 0,
        reclaimedBytesThisRun: 0,
        cumulativeReclaimedBytes: 0,
        cumulativePhysicalFreedBytes: 0,
        peakLimit,
        contentAtStart: scan.contentTotal,
        maxProjectedContent: scan.contentTotal,
        jobs: [],
        ...(warnings.length ? { warnings } : {}),
      },
    };
  }

  const jrnl = journal;
  let removedPacks = 0;
  let removedPackBytes = 0;
  let removedPackPayloadBytes = 0;
  let compactedPacks = 0;
  let compactedGarbageBytes = 0;
  let reclaimedThisRun = 0;
  let completedThisRun = 0;
  let maxProjected = jrnl.startContentBytes;
  let blockedJobId: string | undefined;
  let blocked = false;

  const faultAfter = options.fault === 'crash-mid-compact' ? Math.max(1, options.faultAfterJobs ?? 1) : 0;

  const checkpoint = (): void => writeJournalAtomic(p.journalFile, jrnl);

  for (const job of jrnl.jobs) {
    if (job.state === 'done') continue;

    // 每个作业执行前重新扫描，得到当前真实内容区（含先前作业的新旧卷变化）
    const cur = scanContent(root);

    if (job.kind === 'delete-pack') {
      deletePackFile(job.oldPath);
      job.state = 'done';
      job.reclaimedPhysicalBytes = job.oldSize;
      jrnl.cumulativeReclaimPayloadBytes += job.reclaimPayloadBytes;
      jrnl.cumulativePhysicalFreedBytes += job.oldSize;
      checkpoint();

      removedPacks++;
      removedPackBytes += job.oldSize;
      removedPackPayloadBytes += job.reclaimPayloadBytes;
      reclaimedThisRun += job.reclaimPayloadBytes;
      completedThisRun++;

      if (faultAfter > 0 && completedThisRun >= faultAfter) killForFault();
      continue;
    }

    // compact-pack：峰值投影（旧卷 + 新卷副本同时在内容区）
    const newSizeProjection = job.newSize ?? packFileSizeFor((job.liveEntries ?? []).map((e) => e.size));
    const projected = cur.contentTotal + newSizeProjection;
    maxProjected = Math.max(maxProjected, projected);
    if (projected > peakLimit) {
      // 余量不足以安全搬运：挂起 Campaign，日志保留，下次 gc（或调大峰值后）续跑
      blockedJobId = job.id;
      jrnl.blockedJobId = job.id;
      checkpoint();
      blocked = true;
      break;
    }

    // 1) 分配新卷序号并从旧卷区间搬运到完整新卷（原子发布 + 区间哈希校验）
    const oldIndex = readPackIndex(job.oldPath);
    const seq = nextPackSeq(p.blobsDir);
    const newIndex = writePackFromRanges(p.blobsDir, seq, oldIndex, job.liveEntries ?? []);
    job.newName = newIndex.name;
    job.newSeq = seq;
    job.newSize = newIndex.size;
    job.state = 'new-ready';
    checkpoint();

    // 2) 新卷已完好落盘并可解析，再删除旧卷（切换在磁盘扫描层按新卷序号优先）
    deletePackFile(job.oldPath);
    const physicalFreed = job.oldSize - newIndex.size;
    job.state = 'done';
    job.reclaimedPhysicalBytes = physicalFreed;
    jrnl.cumulativeReclaimPayloadBytes += job.reclaimPayloadBytes;
    jrnl.cumulativePhysicalFreedBytes += Math.max(0, physicalFreed);
    checkpoint();

    compactedPacks++;
    compactedGarbageBytes += job.reclaimPayloadBytes;
    reclaimedThisRun += job.reclaimPayloadBytes;
    completedThisRun++;

    if (faultAfter > 0 && completedThisRun >= faultAfter) killForFault();
  }

  if (!blocked) {
    jrnl.status = 'completed';
    jrnl.blockedJobId = undefined;
    checkpoint();
    try {
      rmSync(p.journalFile, { force: true });
    } catch {
      /* ignore */
    }
    try {
      rmdirSync(p.gcDir);
    } catch {
      /* 目录非空或不存在 */
    }
  }

  // 执行后重新统计原样保留的卷（供报告/断言）
  const afterScan = scanContent(root);
  let keptPacksAfter = 0;
  let keptEntriesAfter = 0;
  for (const pk of afterScan.packs) {
    if (!pk.index) continue;
    if (pk.index.entries.every((e) => roots.has(e.hash))) {
      keptPacksAfter++;
      keptEntriesAfter += pk.index.entries.length;
    }
  }

  const reportJobs: CompactionJobReport[] = jrnl.jobs.map((j) => jobReportFromJournal(j));
  const deleteTotal = jrnl.jobs.filter((j) => j.kind === 'delete-pack').length;
  const compactTotal = jrnl.jobs.length - deleteTotal;

  const compaction: CompactionReport = {
    status: blocked ? 'blocked-peak' : 'completed',
    campaignId: jrnl.campaignId,
    resumed,
    jobsTotal: jrnl.jobs.length,
    deleteJobs: deleteTotal,
    compactJobs: compactTotal,
    jobsDoneBefore,
    jobsCompletedThisRun: completedThisRun,
    totalReclaimPayloadBytes: jrnl.cumulativeReclaimPayloadBytes +
      jrnl.jobs.filter((j) => j.state !== 'done').reduce((s, j) => s + j.reclaimPayloadBytes, 0),
    reclaimedBytesThisRun: reclaimedThisRun,
    cumulativeReclaimedBytes: jrnl.cumulativeReclaimPayloadBytes,
    cumulativePhysicalFreedBytes: jrnl.cumulativePhysicalFreedBytes,
    peakLimit,
    contentAtStart: jrnl.startContentBytes,
    maxProjectedContent: maxProjected,
    ...(blockedJobId ? { blockedJobId } : {}),
    jobs: reportJobs,
    ...(warnings.length ? { warnings } : {}),
  };

  return {
    removedPacks,
    removedPackBytes,
    removedPackPayloadBytes,
    compactedPacks,
    compactedGarbageBytes,
    packTempCleanedBytes,
    keptRootedPacks: keptPacksAfter,
    keptRootedPackEntries: keptEntriesAfter,
    compaction,
  };
}

/** 故障注入：在作业检查点持久化后被 SIGKILL（锁与日志留给重开进程接管/续跑）。 */
function killForFault(): never {
  process.kill(process.pid, 'SIGKILL');
  // 若 SIGKILL 未生效（不可能），抛出以中止
  throw new Error('fault injection did not terminate');
}

/** 删除 packs 目录中超过 maxAgeMs 的非卷临时/残留文件，返回释放字节。 */
function cleanStalePackTemps(packsDir: string, nowMs: number, maxAgeMs = 5_000): number {
  let freed = 0;
  let names: string[] = [];
  try {
    names = readdirSync(packsDir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (/^vol-\d{6}\.pack$/.test(name)) continue;
    const full = join(packsDir, name);
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      if (nowMs - st.mtimeMs < maxAgeMs) continue;
      const size = st.size;
      rmSync(full, { force: true });
      freed += size;
    } catch {
      /* 占用中或已消失 */
    }
  }
  return freed;
}
