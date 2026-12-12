/**
 * 灾备批次生产：一次保存提交 → 一个不可变批次。
 *
 * 批次只携带“基线 + 此前各批尚未覆盖”的载荷字节（内容寻址去重的跨批增量），
 * 但清单中完整保留本次 VersionRecord 的全部文件条目与同批淘汰审计，
 * 因此接收端即使从未见过工作库，也能按序精确重建版本列表与淘汰结果。
 *
 * 生产有两条入口：
 *  1. save 提交成功后，若 <root>/dr-link.json 存在，自动调用 emitForCommittedSave；
 *  2. `dr collect` 依据 library.json 的只追加提交日志（meta.commits）补包，
 *     已存在完整有效批次的序号跳过，损坏/缺失的序号重新打包。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadMeta } from '../library.js';
import { blobFilePath } from '../capacity.js';
import { nowIso, randomId } from '../fs-util.js';
import { SnapshotError } from '../types.js';
import type {
  CommitJournalEntry,
  DrBatchManifest,
  DrSaveReport,
} from '../types.js';
import {
  batchFileName,
  enumerateBatches,
  writeBatchPackage,
  type BatchPayloadSource,
  type InspectedBatch,
} from './format.js';
import { loadBaseline, readDrLink } from './baseline.js';

export interface EmitBatchOptions {
  fault?: 'crash-mid-batch';
}

/**
 * 为一个已提交条目生产批次。
 * @param root 工作库根（读取载荷字节）
 * @param store 灾备区
 * @param entry 提交日志条目（版本 + 同批淘汰）
 */
export function emitCommitBatch(
  root: string,
  store: string,
  entry: CommitJournalEntry,
  options: EmitBatchOptions = {},
): DrSaveReport & { ok: true } {
  const { paths, manifest: baseline } = loadBaseline(store);

  // 已传送到灾备材料侧的哈希并集 = 基线全部载荷 ∪ 各有效批次内嵌载荷
  const shipped = new Set<string>(baseline.blobs.map((b) => b.hash));
  const existing = enumerateBatches(paths.batchesDir);
  const validBySeq = new Map<number, InspectedBatch>();
  for (const b of existing) {
    if (b.valid && b.manifest) {
      for (const p of b.manifest.payloads) shipped.add(p.hash);
      if (!validBySeq.has(b.manifest.seq)) validBySeq.set(b.manifest.seq, b);
    }
  }

  // 本批需要内嵌的增量载荷：版本引用中尚未出现在基线/前序批的哈希
  const needed: BatchPayloadSource[] = [];
  const seenInBatch = new Set<string>();
  let reusedFromMaterial = 0;
  for (const f of entry.version.files) {
    if (seenInBatch.has(f.hash)) continue; // 同一版本内跨路径重复
    seenInBatch.add(f.hash);
    if (shipped.has(f.hash)) {
      reusedFromMaterial++;
      continue;
    }
    const sourcePath = blobFilePath(root, f.hash);
    if (!existsSync(sourcePath)) {
      throw new SnapshotError(
        'DR_IO',
        `生产批次 #${entry.seq} 时缺少工作库载荷 ${f.hash}（${f.path}）：${sourcePath}。` +
          `批次必须在保存提交后、GC 删除前产出；自动关联的库会在每次保存后立即产出。`,
        { seq: entry.seq, hash: f.hash, path: f.path },
      );
    }
    needed.push({ hash: f.hash, size: f.size, sourcePath });
  }

  const batchId = `batch-${randomId()}`;
  const manifest: DrBatchManifest = {
    format: 'snapshot-dr-batch',
    version: 1,
    batchId,
    seq: entry.seq,
    createdAt: entry.committedAt || nowIso(),
    commit: {
      version: entry.version,
      evictions: entry.evictions ?? [],
    },
    payloads: needed.map((p) => ({ hash: p.hash, size: p.size })),
  };

  const finalPath = join(paths.batchesDir, batchFileName(entry.seq, batchId));
  const written = writeBatchPackage(finalPath, manifest, needed, { fault: options.fault });

  return {
    ok: true,
    store: paths.store,
    batchId,
    seq: entry.seq,
    batchFile: finalPath,
    packageBytes: written.packageBytes,
    payloadBytes: written.payloadBytes,
    manifestBytes: written.manifestBytes,
    embeddedBlobs: needed.length,
    reusedFromMaterial,
  };
}

/**
 * save 提交后的自动钩子：仅当工作库关联了灾备区时产出批次。
 * 任何 DR 错误都由调用方捕获并挂到 SaveReport.dr，不影响已成功的保存提交。
 * 未关联灾备时返回 undefined（SaveReport 不带 dr 字段）。
 */
export function emitForCommittedSave(
  root: string,
  entry: CommitJournalEntry,
): DrSaveReport | undefined {
  const link = readDrLink(root);
  if (!link) return undefined;
  try {
    return emitCommitBatch(root, link.store, entry);
  } catch (err) {
    return { ok: false, store: link.store, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface CollectReport {
  ok: true;
  store: string;
  baselineSeq: number;
  emitted: Array<{ seq: number; batchId: string; packageBytes: number; payloadBytes: number; embeddedBlobs: number }>;
  alreadyComplete: number[];
  missingJournal: boolean;
  totalBatchBytes: number;
}

/**
 * 显式分批/补包：按提交顺序为所有“尚无有效完整批次”的提交产出批次。
 * 暂停接收不影响本命令（它只负责把材料写入灾备区 batches/）。
 */
export function collectBatches(
  root: string,
  store: string,
  options: EmitBatchOptions = {},
): CollectReport {
  const rootAbs = root; // 调用方已 resolve
  const { paths, manifest: baseline } = loadBaseline(store);
  const meta = loadMeta(rootAbs);

  const validSeqs = new Set<number>();
  for (const b of enumerateBatches(paths.batchesDir)) {
    if (b.valid && b.manifest) validSeqs.add(b.manifest.seq);
  }

  // 权威来源：提交日志；旧库没有日志时退化为当前可见版本（淘汰审计无法逐批归因，
  // 但自动关联的库自本版本起每次保存都会写日志）。
  let entries: CommitJournalEntry[];
  let missingJournal = false;
  if (Array.isArray(meta.commits) && meta.commits.length > 0) {
    entries = [...meta.commits].sort((a, b) => a.seq - b.seq);
  } else {
    missingJournal = true;
    entries = meta.versions.map((v) => ({ seq: v.seq, version: v, evictions: [], committedAt: v.createdAt }));
  }

  const emitted: CollectReport['emitted'] = [];
  const alreadyComplete: number[] = [];
  for (const entry of entries) {
    if (entry.seq <= baseline.baselineSeq) {
      alreadyComplete.push(entry.seq); // 基线已覆盖
      continue;
    }
    if (validSeqs.has(entry.seq)) {
      alreadyComplete.push(entry.seq);
      continue;
    }
    const r = emitCommitBatch(rootAbs, store, entry, options);
    if (r.ok) {
      emitted.push({
        seq: r.seq,
        batchId: r.batchId,
        packageBytes: r.packageBytes,
        payloadBytes: r.payloadBytes,
        embeddedBlobs: r.embeddedBlobs,
      });
    }
  }

  // 重新统计正式批次文件总字节（“三批含清单合计传送”口径）
  let totalBatchBytes = 0;
  for (const b of enumerateBatches(paths.batchesDir)) {
    if (b.valid) totalBatchBytes += b.packageBytes;
  }

  return {
    ok: true,
    store: paths.store,
    baselineSeq: baseline.baselineSeq,
    emitted,
    alreadyComplete,
    missingJournal,
    totalBatchBytes,
  };
}
