/**
 * 灾备接收与灾难恢复：仅凭灾备区中的只读基线 + 已收到的批次材料，
 * 在一个新的（或已有的）快照库目录中重建到“最后一批完整连续提交”。
 *
 * 关键不变量：
 * 1. 每个批次先把内嵌载荷以临时文件 + 原子 rename 落进 replica/blobs，
 *    再在元数据锁内做“校验序号 → 追加版本/淘汰/日志 → 原子发布 library.json”。
 *    元数据提交是批次生效的唯一标志；载荷先落盘而元数据未前进时，重放幂等。
 * 2. 严格按 seq 连续应用：从 replica 当前 nextSeq 开始，只有存在**完整有效**
 *    批次（容器尾校验 + 逐载荷 sha256 全通过）才推进；遇到截断/损坏/缺失的
 *    末批立即停止，恢复点即上一个完整批 —— 末批传输中断也能恢复。
 * 3. 暂停标记存在时不做任何应用（接收暂停）；暂停期间生产侧照常保存/淘汰/GC，
 *    批次已在灾备区累积，resume 后一次补齐全部漏收批次。
 * 4. 整个过程不读取工作库 root —— 工作库丢失时仅靠基线与材料即可恢复。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  initLibrary,
  loadMeta,
  resolvePaths,
  withMetaLock,
  writeMetaAtomic,
} from '../library.js';
import { copyAndHash, nowIso, sleepMs } from '../fs-util.js';
import { verifyBlob } from '../integrity.js';
import { SnapshotError } from '../types.js';
import type {
  EvictionRecord,
  LibraryMeta,
  VersionRecord,
} from '../types.js';
import {
  enumerateBatches,
  extractBatchPayloads,
  type InspectedBatch,
} from './format.js';
import { loadBaseline } from './baseline.js';
import type { DrPaths } from './format.js';
import type { DrBaselineManifest } from '../types.js';

export const REPLICA_PAUSE_FILE = 'dr-receive-paused.json';

export interface DrVersionSummary {
  seq: number;
  id: string;
  message: string;
  createdAt: string;
  fileCount: number;
  bytes: number;
}

export interface IncompleteBatchInfo {
  seq?: number;
  file?: string;
  reason: string;
}

export interface ApplyDrOptions {
  /** 接收端（重建出的快照库）目录；不存在则先用基线播种 */
  replica: string;
  /** 暂停点：等待该屏障文件出现后再继续（确定性测试用） */
  holdBarrier?: string;
  /** 屏障等待上限 ms */
  barrierTimeoutMs?: number;
}

export interface ApplyDrResult {
  ok: true;
  paused: boolean;
  store: string;
  replica: string;
  baselineId: string;
  baselineSeq: number;
  seededFromBaseline: boolean;
  appliedSeqs: number[];
  alreadyAppliedSeqs: number[];
  /** 重建库当前 nextSeq（= 最后完整提交 seq + 1） */
  nextSeq: number;
  /** 最后一个完整连续提交序号 */
  recoveredSeq: number;
  /** 已存在但尚未应用的有效批次序号（被断批挡住的后续批也列出） */
  pendingSeqs: number[];
  /** 阻断连续推进的不完整/无效批次（通常是中断的末批） */
  incomplete?: IncompleteBatchInfo;
  invalidBatches: Array<{ file: string; seq?: number; reason: string }>;
  partialTempCount: number;
  pausedMarker?: string;
  elapsedMs: number;
  versions: DrVersionSummary[];
  evictions: EvictionRecord[];
  config: LibraryMeta['config'];
}

/** 暂停接收：在灾备区 state/ 与（可选）接收端目录写暂停标记。 */
export function pauseReceive(store: string, replica?: string): { markers: string[] } {
  const { paths } = loadBaseline(store); // 确认灾备区有效
  const markers: string[] = [];
  const marker = { paused: true, at: nowIso(), pid: process.pid };
  mkdirSync(paths.stateDir, { recursive: true });
  writeFileSync(paths.pauseMarker, JSON.stringify(marker, null, 2), 'utf8');
  markers.push(paths.pauseMarker);
  if (replica) {
    mkdirSync(replica, { recursive: true });
    const rf = join(replica, REPLICA_PAUSE_FILE);
    writeFileSync(rf, JSON.stringify(marker, null, 2), 'utf8');
    markers.push(rf);
  }
  return { markers };
}

/** 恢复接收：删除灾备区与接收端的暂停标记（文件不存在视为已恢复）。 */
export function resumeReceive(store: string, replica?: string): { removed: string[] } {
  const { paths } = loadBaseline(store);
  const removed: string[] = [];
  removeIfExists(paths.pauseMarker, removed);
  if (replica) removeIfExists(join(replica, REPLICA_PAUSE_FILE), removed);
  return { removed };
}

function removeIfExists(file: string, removed: string[]): void {
  try {
    unlinkSync(file);
    removed.push(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

export function isReceivePaused(store: string, replica?: string): { paused: boolean; marker?: string } {
  const { paths } = loadBaseline(store);
  if (existsSync(paths.pauseMarker)) return { paused: true, marker: paths.pauseMarker };
  if (replica && existsSync(join(replica, REPLICA_PAUSE_FILE))) {
    return { paused: true, marker: join(replica, REPLICA_PAUSE_FILE) };
  }
  return { paused: false };
}

/**
 * 把灾备区材料应用到 replica 库。详见模块头不变量。
 * 该函数不接触工作库 root。
 */
export function applyDrStore(store: string, options: ApplyDrOptions): ApplyDrResult {
  const started = Date.now();
  const storeAbs = resolve(store);
  const replicaAbs = resolve(options.replica);
  const { paths, manifest: baseline } = loadBaseline(storeAbs);

  // 0) 暂停检查优先：暂停期间不播种、不应用，保存/淘汰/GC 在工作侧照常。
  const pause = isReceivePaused(storeAbs, replicaAbs);
  if (pause.paused) {
    const meta = safeLoadMeta(replicaAbs);
    // 接收端尚未播种时，用基线快照展示暂停点（基线本身就是最近的完整材料）
    const viewMeta: LibraryMeta = meta ?? baseline.meta;
    return {
      ok: true,
      paused: true,
      store: storeAbs,
      replica: replicaAbs,
      baselineId: baseline.baselineId,
      baselineSeq: baseline.baselineSeq,
      seededFromBaseline: false,
      appliedSeqs: [],
      alreadyAppliedSeqs: viewMeta.versions.map((v) => v.seq),
      nextSeq: viewMeta.nextSeq,
      recoveredSeq: viewMeta.nextSeq - 1,
      pendingSeqs: [],
      invalidBatches: [],
      partialTempCount: 0,
      pausedMarker: pause.marker,
      elapsedMs: Date.now() - started,
      versions: summarize(viewMeta.versions),
      evictions: viewMeta.evictions,
      config: viewMeta.config,
    };
  }

  // 确定性暂停点（屏障文件）：用于多进程场景测试“接收已启动但暂缓应用”
  if (options.holdBarrier) {
    waitForBarrier(options.holdBarrier, options.barrierTimeoutMs ?? 120_000);
  }

  // 1) 播种/打开接收端库
  let seededFromBaseline = false;
  let meta: LibraryMeta;
  if (existsSync(join(replicaAbs, 'library.json'))) {
    meta = loadMeta(replicaAbs);
  } else {
    seedReplicaFromBaseline(replicaAbs, paths, baseline);
    seededFromBaseline = true;
    meta = loadMeta(replicaAbs);
  }

  // 2) 巡检全部正式批次（完整校验），按 seq 建有效映射
  const inspected = enumerateBatches(paths.batchesDir);
  const validBySeq = new Map<number, InspectedBatch>();
  const invalidBatches: ApplyDrResult['invalidBatches'] = [];
  for (const b of inspected) {
    if (b.valid && b.manifest) {
      if (!validBySeq.has(b.manifest.seq)) validBySeq.set(b.manifest.seq, b);
    } else {
      invalidBatches.push({ file: b.file, seq: b.seqFromName, reason: b.invalidReason ?? '无效批次' });
    }
  }
  const partialTempCount = countPartialTemps(paths.batchesDir);

  // 3) 按 seq 连续应用
  const appliedSeqs: number[] = [];
  const alreadyAppliedSeqs: number[] = [];
  // replica 的 nextSeq 即“下一个待应用序号”；小于它的有效批次视为已应用（崩溃重放/重复 receive）
  const expected0 = meta.nextSeq;
  for (const b of inspected) {
    if (b.valid && b.manifest && b.manifest.seq < expected0) alreadyAppliedSeqs.push(b.manifest.seq);
  }
  alreadyAppliedSeqs.sort((a, b) => a - b);

  let expected = expected0;
  let incomplete: IncompleteBatchInfo | undefined;

  for (;;) {
    const batch = validBySeq.get(expected);
    if (!batch || !batch.manifest) {
      // 连续流在此断开。只有存在“末批未完成/损坏”的证据时才报告 incomplete
      // （被截断的正式包、同序号临时文件）；若材料恰好止于最后一个完整提交，
      // 则干净结束——恢复点 recoveredSeq 即最后一批完整提交。
      const blocker =
        invalidBatches.find((x) => x.seq === expected) ??
        invalidBatches.find((x) => x.file.includes(`/${String(expected).padStart(6, '0')}-`));
      if (blocker) {
        incomplete = { seq: expected, file: blocker.file, reason: blocker.reason };
      } else if (hasPartialForSeq(paths.batchesDir, expected)) {
        incomplete = { seq: expected, reason: '该批只有未完成的临时文件（传输/生产中断）' };
      }
      break;
    }

    const manifest = batch.manifest;
    // 3a) 抽取内嵌载荷到 replica blobs（幂等；内容哈希逐个校验）
    extractBatchPayloads(batch.file, resolvePaths(replicaAbs).blobsDir);

    // 3b) 应用前核对版本清单引用的全部载荷在 replica 中完好（基线 + 本批 + 前序批）
    const missing: string[] = [];
    for (const f of manifest.commit.version.files) {
      const v = verifyBlob(replicaAbs, f.hash, f.size);
      if (!v.ok) missing.push(`${f.path}(${f.hash.slice(0, 12)}:${v.reason})`);
    }
    if (missing.length > 0) {
      throw new SnapshotError(
        'DR_BATCH_INVALID',
        `批次 #${expected} 的清单引用载荷不完整，拒绝应用: ${missing.join('; ')}`,
        { seq: expected, missing },
      );
    }

    // 3c) 元数据事务：序号/内容双重核对后原子发布版本 + 淘汰 + 提交日志
    withMetaLock(replicaAbs, (m) => {
      if (m.nextSeq !== expected) {
        throw new SnapshotError(
          'DR_BATCH_INVALID',
          `接收端序号错位：期望应用 #${expected}，但库 nextSeq=${m.nextSeq}`,
        );
      }
      const version: VersionRecord = cloneJson(manifest.commit.version);
      const evictions: EvictionRecord[] = (manifest.commit.evictions ?? []).map((e) => ({ ...e }));

      if (version.seq !== expected) {
        throw new SnapshotError('DR_BATCH_INVALID', `批次清单版本序号 ${version.seq} 与批次序号 ${expected} 不一致`);
      }

      // 复现源库提交的原子效果：同批淘汰的版本从可见列表移除
      // （只追加淘汰审计记录而不移除版本，会让恢复端列表多出已淘汰版本）。
      const victimSeqs = new Set(evictions.map((e) => e.seq));
      m.versions = m.versions.filter((v) => v.seq !== expected && !victimSeqs.has(v.seq));
      m.versions.push(version);
      m.versions.sort((a, b) => a.seq - b.seq);
      for (const e of evictions) {
        if (!m.evictions.some((x) => x.seq === e.seq && x.versionId === e.versionId)) m.evictions.push({ ...e });
      }
      m.evictions.sort((a, b) => a.seq - b.seq);
      m.nextSeq = expected + 1;
      if (!Array.isArray(m.commits)) m.commits = [];
      if (!m.commits.some((c) => c.seq === expected)) {
        m.commits.push({
          seq: expected,
          version: cloneJson(version),
          evictions: evictions.map((e) => ({ ...e })),
          committedAt: version.createdAt,
        });
      }
    });

    appliedSeqs.push(expected);
    expected += 1;
  }

  const finalMeta = loadMeta(replicaAbs);
  const pendingSeqs = inspected
    .filter((b) => b.valid && b.manifest && b.manifest.seq >= finalMeta.nextSeq)
    .map((b) => b.manifest!.seq)
    .filter((seq, i, arr) => arr.indexOf(seq) === i)
    .sort((a, b) => a - b);

  return {
    ok: true,
    paused: false,
    store: storeAbs,
    replica: replicaAbs,
    baselineId: baseline.baselineId,
    baselineSeq: baseline.baselineSeq,
    seededFromBaseline,
    appliedSeqs,
    alreadyAppliedSeqs,
    nextSeq: finalMeta.nextSeq,
    recoveredSeq: finalMeta.nextSeq - 1,
    pendingSeqs,
    incomplete,
    invalidBatches,
    partialTempCount,
    elapsedMs: Date.now() - started,
    versions: summarize(finalMeta.versions),
    evictions: finalMeta.evictions,
    config: finalMeta.config,
  };
}

/** 用基线材料播种一个全新接收端库（布局 + 全部基线载荷 + 基线元数据快照）。 */
function seedReplicaFromBaseline(
  replicaAbs: string,
  paths: DrPaths,
  baseline: DrBaselineManifest,
): void {
  // initLibrary 建好标准布局并写一份空元数据；随后用基线快照整体替换。
  initLibrary(replicaAbs, {
    historyCapacity: baseline.config.historyCapacity,
    ingestPeak: baseline.config.ingestPeak,
  });
  const rp = resolvePaths(replicaAbs);
  mkdirSync(rp.blobsDir, { recursive: true });

  // 复制基线载荷（边复制边哈希校验）
  for (const b of baseline.blobs) {
    const src = join(paths.baselineBlobsDir, b.hash.slice(0, 2), b.hash);
    const dest = join(rp.blobsDir, b.hash.slice(0, 2), b.hash);
    const copied = copyAndHash(src, dest);
    if (copied.hash !== b.hash || copied.size !== b.size) {
      throw new SnapshotError('DR_BATCH_INVALID', `基线载荷播种失败: ${b.hash}`);
    }
  }

  // 直接发布基线元数据快照（租约已在基线中清空），保持所有时间戳/ID/淘汰记录
  const seededMeta: LibraryMeta = { ...cloneJson(baseline.meta), leases: [] };
  writeMetaAtomic(replicaAbs, seededMeta);
}

function countPartialTemps(batchesDir: string): number {
  try {
    return readdirSync(batchesDir).filter((n) => !/^(\d{6})-(batch-[0-9a-f]+)\.batch$/.test(n)).length;
  } catch {
    return 0;
  }
}

function hasPartialForSeq(batchesDir: string, seq: number): boolean {
  const prefix = `${String(seq).padStart(6, '0')}-`;
  let names: string[];
  try {
    names = readdirSync(batchesDir);
  } catch {
    return false;
  }
  return names.some((n) => n.startsWith(prefix) && (n.includes('.tmp-') || !n.endsWith('.batch')));
}

function waitForBarrier(barrier: string, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(barrier)) return;
    sleepMs(50);
  }
  throw new SnapshotError('LOCK_TIMEOUT', `等待接收屏障超时: ${barrier}`);
}

function safeLoadMeta(root: string): LibraryMeta | null {
  try {
    return loadMeta(root);
  } catch {
    return null;
  }
}

function summarize(versions: VersionRecord[]): DrVersionSummary[] {
  return versions.map((v) => ({
    seq: v.seq,
    id: v.id,
    message: v.message,
    createdAt: v.createdAt,
    fileCount: v.files.length,
    bytes: v.files.reduce((s, f) => s + f.size, 0),
  }));
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** 供 CLI/测试读取暂停标记内容。 */
export function readPauseMarker(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}
