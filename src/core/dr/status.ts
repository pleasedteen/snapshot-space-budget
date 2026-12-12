/**
 * 灾备区状态巡检与完整性校验：供 `dr status` / `dr verify` 使用。
 * 汇总基线、批次传送字节账、连续完整进度、暂停状态与接收端进度。
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadMeta } from '../library.js';
import {
  enumerateBatches,
  listPartialBatchTemps,
} from './format.js';
import { loadBaseline, verifyBaseline } from './baseline.js';
import { isReceivePaused } from './receiver.js';
import type { InspectedBatch } from './format.js';

export interface DrBatchStatus {
  seq: number;
  batchId?: string;
  file: string;
  name: string;
  packageBytes: number;
  payloadBytes: number;
  manifestBytes: number;
  embeddedBlobs: number;
  valid: boolean;
  invalidReason?: string;
  createdAt?: string;
  message?: string;
}

export interface DrStatusReport {
  ok: true;
  store: string;
  storeId: string;
  createdAt: string;
  baseline: {
    baselineId: string;
    baselineSeq: number;
    createdAt: string;
    blobCount: number;
    blobBytes: number;
    readOnly: boolean;
    manifestFile: string;
  };
  pause: { paused: boolean; marker?: string };
  batches: DrBatchStatus[];
  /** 全部正式批次容器文件字节合计（含清单/帧/校验尾）——“批次传送量”口径 */
  batchTransferBytes: number;
  /** 有效批次内嵌载荷原始字节合计 */
  batchPayloadBytes: number;
  validBatchCount: number;
  invalidBatchCount: number;
  partialTemps: Array<{ name: string; size: number }>;
  /** 从 baselineSeq+1 起连续完整的最大序号（最后一批完整提交） */
  latestCompleteSeq: number;
  /** 第一个断档序号（其批次缺失/无效）；全连续时为 null */
  gapSeq: number | null;
  replica?: {
    root: string;
    initialized: boolean;
    nextSeq?: number;
    recoveredSeq?: number;
    versionSeqs: number[];
    evictionCount: number;
  };
}

export function drStatus(store: string, replica?: string): DrStatusReport {
  const { storeAbs, paths, descriptor, manifest: baseline } = loadBaseline(store);
  const inspected = enumerateBatches(paths.batchesDir);
  const temps = listPartialBatchTemps(paths.batchesDir);
  const pause = isReceivePaused(storeAbs, replica);

  const batches: DrBatchStatus[] = inspected.map((b: InspectedBatch): DrBatchStatus => {
    const m = b.manifest;
    return {
      seq: m?.seq ?? b.seqFromName ?? -1,
      batchId: m?.batchId,
      file: b.file,
      name: b.name,
      packageBytes: b.packageBytes,
      payloadBytes: m ? m.payloads.reduce((s, p) => s + p.size, 0) : 0,
      manifestBytes: m ? Buffer.byteLength(JSON.stringify(m), 'utf8') : 0,
      embeddedBlobs: m?.payloads.length ?? 0,
      valid: b.valid,
      invalidReason: b.invalidReason,
      createdAt: m?.createdAt,
      message: m?.commit.version.message,
    };
  });

  const validSeqs = new Set<number>();
  let batchTransferBytes = 0;
  let batchPayloadBytes = 0;
  let invalidBatchCount = 0;
  for (const b of inspected) {
    if (b.valid && b.manifest) {
      validSeqs.add(b.manifest.seq);
      batchTransferBytes += b.packageBytes;
      batchPayloadBytes += b.manifest.payloads.reduce((s, p) => s + p.size, 0);
    } else {
      invalidBatchCount++;
    }
  }

  // 连续完整前缀
  let latestCompleteSeq = baseline.baselineSeq;
  let gapSeq: number | null = null;
  for (let seq = baseline.baselineSeq + 1; ; seq++) {
    if (validSeqs.has(seq)) latestCompleteSeq = seq;
    else {
      gapSeq = seq;
      break;
    }
  }

  let replicaInfo: DrStatusReport['replica'];
  if (replica) {
    const r = resolveReplica(replica);
    if (existsSync(join(r, 'library.json'))) {
      const meta = loadMeta(r);
      replicaInfo = {
        root: r,
        initialized: true,
        nextSeq: meta.nextSeq,
        recoveredSeq: meta.nextSeq - 1,
        versionSeqs: meta.versions.map((v) => v.seq),
        evictionCount: meta.evictions.length,
      };
    } else {
      replicaInfo = { root: r, initialized: false, versionSeqs: [], evictionCount: 0 };
    }
  }

  return {
    ok: true,
    store: storeAbs,
    storeId: descriptor.storeId,
    createdAt: descriptor.createdAt,
    baseline: {
      baselineId: baseline.baselineId,
      baselineSeq: baseline.baselineSeq,
      createdAt: baseline.createdAt,
      blobCount: baseline.blobCount,
      blobBytes: baseline.blobBytes,
      readOnly: baseline.readOnly,
      manifestFile: paths.baselineManifest,
    },
    pause,
    batches,
    batchTransferBytes,
    batchPayloadBytes,
    validBatchCount: inspected.length - invalidBatchCount,
    invalidBatchCount,
    partialTemps: temps,
    latestCompleteSeq,
    gapSeq,
    replica: replicaInfo,
  };
}

export interface DrVerifyReport {
  ok: boolean;
  baseline: ReturnType<typeof verifyBaseline>;
  batches: Array<{ seq: number; name: string; valid: boolean; reason?: string; packageBytes: number }>;
  invalidBatchCount: number;
  partialTempCount: number;
  latestCompleteSeq: number;
}

/** 全量 DR 材料校验：基线载荷哈希 + 每个批次容器/载荷哈希 + 连续性。 */
export function verifyDr(store: string): DrVerifyReport {
  const { paths, manifest: baseline } = loadBaseline(store);
  const baselineCheck = verifyBaseline(store);
  const inspected = enumerateBatches(paths.batchesDir);
  const batches = inspected.map((b) => ({
    seq: b.manifest?.seq ?? b.seqFromName ?? -1,
    name: b.name,
    valid: b.valid,
    reason: b.invalidReason,
    packageBytes: b.packageBytes,
  }));
  const invalidBatchCount = batches.filter((b) => !b.valid).length;
  const temps = listPartialBatchTemps(paths.batchesDir);

  const validSeqs = new Set<number>();
  for (const b of inspected) if (b.valid && b.manifest) validSeqs.add(b.manifest.seq);
  let latestCompleteSeq = baseline.baselineSeq;
  for (let seq = baseline.baselineSeq + 1; validSeqs.has(seq); seq++) latestCompleteSeq = seq;

  return {
    ok: baselineCheck.ok && invalidBatchCount === 0,
    baseline: baselineCheck,
    batches,
    invalidBatchCount,
    partialTempCount: temps.length,
    latestCompleteSeq,
  };
}

function resolveReplica(p: string): string {
  return resolve(p);
}
