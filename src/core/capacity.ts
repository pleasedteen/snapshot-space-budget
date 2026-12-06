import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePaths, blobPath } from './library.js';
import { walkRegularFiles } from './fs-util.js';
import { buildLocationIndex, scanPackFiles } from './pack-store.js';
import type { PackScanInfo } from './pack-store.js';
import type { FileEntry, LibraryMeta, VersionRecord } from './types.js';

/** 所有可见版本引用的哈希 -> 原始字节数（去重后的历史内容集）。 */
export function visibleBlobMap(meta: LibraryMeta): Map<string, number> {
  const map = new Map<string, number>();
  for (const v of meta.versions) {
    for (const f of v.files) {
      // 同一哈希大小必然相同；若元数据出现不一致以首次记录为准
      if (!map.has(f.hash)) map.set(f.hash, f.size);
    }
  }
  return map;
}

/** 历史容量口径：所有可见版本去重后的内容字节。 */
export function historyDedupBytes(meta: LibraryMeta): number {
  let total = 0;
  for (const size of visibleBlobMap(meta).values()) total += size;
  return total;
}

/** 所有活跃租约固定的哈希集合（进行中的保存/恢复必须保留）。 */
export function leaseBlobSet(meta: LibraryMeta): Set<string> {
  const set = new Set<string>();
  for (const lease of meta.leases) {
    for (const h of lease.blobs) set.add(h);
    if (lease.restore) for (const f of lease.restore.files) set.add(f.hash);
  }
  return set;
}

export interface BlobDiskInfo {
  hash: string;
  /** 磁盘上载荷文件的实际字节数（正常应等于原始大小） */
  size: number;
  path: string;
}

export interface StagingFileInfo {
  path: string;
  size: number;
  /** staging/<saveId>/... 中的 saveId；直接散放在 staging 下则为 undefined */
  saveId?: string;
}

export interface ContentScan {
  blobs: BlobDiskInfo[];
  blobBytes: number;
  /** pack 卷扫描结果（正式卷 + 临时残留） */
  packs: PackScanInfo[];
  /** 正式卷文件物理字节（stat 实际大小，含卷头/索引/尾注） */
  packBytes: number;
  /** 卷内全部逻辑条目原始字节之和（去重前的卷内条目口径） */
  packPayloadBytes: number;
  /** packs 目录下非卷临时/残留文件字节（搬运中的新副本等） */
  packTempBytes: number;
  staging: StagingFileInfo[];
  stagingBytes: number;
  /** 入库峰值口径：内容区全部物理副本字节（扁平载荷 + 卷 + 卷临时 + staging），每份按实际/原始字节计 */
  contentTotal: number;
}

/** 扫描库内容区（blobs 扁平载荷、packs 卷、staging），得到物理字节账。 */
export function scanContent(root: string): ContentScan {
  const p = resolvePaths(root);
  const blobs: BlobDiskInfo[] = [];
  let blobBytes = 0;

  // blobs 两级分片：blobs/ab/<hash>（传统扁平布局）
  if (existsDir(p.blobsDir)) {
    for (const shard of readdirSync(p.blobsDir, { withFileTypes: true })) {
      if (!shard.isDirectory() || !/^[0-9a-f]{2}$/.test(shard.name)) continue;
      const shardDir = join(p.blobsDir, shard.name);
      for (const ent of readdirSync(shardDir, { withFileTypes: true })) {
        if (!ent.isFile() || !/^[0-9a-f]{64}$/.test(ent.name)) continue;
        const full = join(shardDir, ent.name);
        const size = statSync(full).size;
        blobs.push({ hash: ent.name, size, path: full });
        blobBytes += size;
      }
    }
  }

  // blobs/packs/vol-*.pack（打包布局）
  const packScan = scanPackFiles(p.blobsDir);
  let packPayloadBytes = 0;
  for (const pk of packScan.packs) {
    if (pk.index) for (const e of pk.index.entries) packPayloadBytes += e.size;
  }

  const staging: StagingFileInfo[] = [];
  let stagingBytes = 0;
  if (existsDir(p.stagingDir)) {
    for (const f of walkRegularFiles(p.stagingDir)) {
      const size = statSync(f).size;
      const rel = f.slice(p.stagingDir.length + 1);
      const firstSep = rel.indexOf('/');
      const saveId = firstSep > 0 ? rel.slice(0, firstSep) : undefined;
      staging.push({ path: f, size, saveId });
      stagingBytes += size;
    }
  }

  return {
    blobs,
    blobBytes,
    packs: packScan.packs,
    packBytes: packScan.packBytes,
    packPayloadBytes,
    packTempBytes: packScan.tempBytes,
    staging,
    stagingBytes,
    contentTotal: blobBytes + packScan.packBytes + packScan.tempBytes + stagingBytes,
  };
}

function existsDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 计算为容纳新版本、满足历史容量所需的“最旧前缀淘汰”方案。
 *
 * 规则：
 * - 把候选集合 = 当前可见版本 + 新版本，按哈希去重计字节；
 * - 若已不超容量，不淘汰；
 * - 否则从最旧版本开始逐个淘汰，每淘汰一个都用剩余版本 + 新版本重算去重字节，
 *   首次满足容量即停止 —— 这是满足要求的最少版本数（且淘汰顺序固定为最旧优先）；
 * - 若淘汰掉全部旧版本后只剩新版本仍超容量，返回 TOO_LARGE：
 *   此时调用方必须中止保存，原有版本全部保留。
 */
export type EvictionPlan =
  | { ok: true; evict: VersionRecord[]; dedupAfter: number }
  | { ok: false; reason: 'TOO_LARGE'; newVersionBytes: number };

export function planEviction(meta: LibraryMeta, newFiles: FileEntry[], historyCapacity: number): EvictionPlan {
  const oldestFirst = [...meta.versions]; // versions 约定最旧在前

  const dedupBytesOf = (versions: VersionRecord[], extra: FileEntry[]): number => {
    const map = new Map<string, number>();
    for (const v of versions) for (const f of v.files) if (!map.has(f.hash)) map.set(f.hash, f.size);
    for (const f of extra) if (!map.has(f.hash)) map.set(f.hash, f.size);
    let total = 0;
    for (const s of map.values()) total += s;
    return total;
  };

  const initial = dedupBytesOf(oldestFirst, newFiles);
  if (initial <= historyCapacity) {
    return { ok: true, evict: [], dedupAfter: initial };
  }

  const evict: VersionRecord[] = [];
  const remaining = [...oldestFirst];
  while (remaining.length > 0) {
    const victim = remaining.shift()!;
    evict.push(victim);
    const total = dedupBytesOf(remaining, newFiles);
    if (total <= historyCapacity) {
      return { ok: true, evict, dedupAfter: total };
    }
  }

  // 所有旧版本都淘汰后，只剩新版本自身
  const newOnly = dedupBytesOf([], newFiles);
  return { ok: false, reason: 'TOO_LARGE', newVersionBytes: newOnly };
}

/** 单条载荷的标准路径（供恢复/保存/校验复用）。 */
export function blobFilePath(root: string, hash: string): string {
  return blobPath(resolvePaths(root), hash);
}

export interface Accounting {
  historyUsed: number;
  historyCapacity: number;
  historyRemaining: number;
  /** 扁平哈希载荷文件数（blobs/xx/<hash>） */
  blobFileCount: number;
  blobBytesOnDisk: number;
  /** pack 卷文件数（blobs/packs/vol-*.pack） */
  packFileCount: number;
  /** pack 卷文件物理字节（含卷头/索引/尾注） */
  packBytesOnDisk: number;
  /** pack 卷内逻辑条目原始字节之和 */
  packPayloadBytes: number;
  /** packs 目录临时/残留字节 */
  packTempBytes: number;
  stagingBytes: number;
  stagingFileCount: number;
  contentTotal: number;
  ingestPeak: number;
  peakRemaining: number;
  /** 被可见版本引用的逻辑载荷字节（按原始大小，去重口径） */
  liveBlobBytes: number;
  /** 仅被活跃租约（如进行中的恢复）固定的载荷字节 */
  leasePinnedBytes: number;
  /** 既无可见版本引用、也无租约固定的载荷字节（淘汰未回收 + 孤儿，含混合卷内垃圾条目） */
  garbageBytes: number;
  garbageBlobCount: number;
}

/** 汇总两套容量账，供 stats/演示/验证断言使用。 */
export function accounting(root: string, meta: LibraryMeta): Accounting {
  const scan = scanContent(root);
  const visible = visibleBlobMap(meta);
  const pinned = leaseBlobSet(meta);

  let liveBlobBytes = 0;
  let leasePinnedBytes = 0;
  let garbageBytes = 0;
  let garbageBlobCount = 0;

  // 扁平载荷：每个磁盘文件即一个逻辑哈希
  for (const b of scan.blobs) {
    if (visible.has(b.hash)) liveBlobBytes += b.size;
    else if (pinned.has(b.hash)) leasePinnedBytes += b.size;
    else {
      garbageBytes += b.size;
      garbageBlobCount++;
    }
  }

  // pack 卷：按统一位置索引对“每个逻辑哈希”分类（压缩重叠期新旧卷中的同一哈希只计一次）
  const locations = buildLocationIndex(resolvePaths(root).blobsDir);
  for (const loc of locations.values()) {
    if (loc.kind !== 'pack') continue;
    if (visible.has(loc.hash)) liveBlobBytes += loc.size;
    else if (pinned.has(loc.hash)) leasePinnedBytes += loc.size;
    else {
      garbageBytes += loc.size;
      garbageBlobCount++;
    }
  }

  const historyUsed = historyDedupBytes(meta);
  return {
    historyUsed,
    historyCapacity: meta.config.historyCapacity,
    historyRemaining: Math.max(0, meta.config.historyCapacity - historyUsed),
    blobFileCount: scan.blobs.length,
    blobBytesOnDisk: scan.blobBytes,
    packFileCount: scan.packs.length,
    packBytesOnDisk: scan.packBytes,
    packPayloadBytes: scan.packPayloadBytes,
    packTempBytes: scan.packTempBytes,
    stagingBytes: scan.stagingBytes,
    stagingFileCount: scan.staging.length,
    contentTotal: scan.contentTotal,
    ingestPeak: meta.config.ingestPeak,
    peakRemaining: Math.max(0, meta.config.ingestPeak - scan.contentTotal),
    liveBlobBytes,
    leasePinnedBytes,
    garbageBytes,
    garbageBlobCount,
  };
}
