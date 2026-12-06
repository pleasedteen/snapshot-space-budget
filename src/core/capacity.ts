import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePaths, blobPath } from './library.js';
import { walkRegularFiles } from './fs-util.js';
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
  staging: StagingFileInfo[];
  stagingBytes: number;
  /** 入库峰值口径：内容区全部物理副本字节（blobs + staging），每份按原始字节计 */
  contentTotal: number;
}

/** 扫描库内容区（blobs 与 staging），得到物理字节账。 */
export function scanContent(root: string): ContentScan {
  const p = resolvePaths(root);
  const blobs: BlobDiskInfo[] = [];
  let blobBytes = 0;

  // blobs 两级分片：blobs/ab/<hash>
  if (existsDir(p.blobsDir)) {
    for (const shard of readdirSync(p.blobsDir, { withFileTypes: true })) {
      if (!shard.isDirectory() || !/^[0-9a-f]{2}$/.test(shard.name)) continue;
      const shardDir = join(p.blobsDir, shard.name);
      let entries: import('node:fs').Dirent[];
      try {
        entries = readdirSync(shardDir, { withFileTypes: true });
      } catch {
        // 分片目录可能正被并发 GC 清理
        continue;
      }
      for (const ent of entries) {
        if (!ent.isFile() || !/^[0-9a-f]{64}$/.test(ent.name)) continue;
        const full = join(shardDir, ent.name);
        let size: number;
        try {
          size = statSync(full).size;
        } catch (err) {
          // 并发 GC 可能在枚举与 stat 之间删掉该文件：按已消失处理
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw err;
        }
        blobs.push({ hash: ent.name, size, path: full });
        blobBytes += size;
      }
    }
  }

  const staging: StagingFileInfo[] = [];
  let stagingBytes = 0;
  if (existsDir(p.stagingDir)) {
    for (const f of walkRegularFiles(p.stagingDir)) {
      let size: number;
      try {
        size = statSync(f).size;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
      const rel = f.slice(p.stagingDir.length + 1);
      const firstSep = rel.indexOf('/');
      const saveId = firstSep > 0 ? rel.slice(0, firstSep) : undefined;
      staging.push({ path: f, size, saveId });
      stagingBytes += size;
    }
  }

  return { blobs, blobBytes, staging, stagingBytes, contentTotal: blobBytes + stagingBytes };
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
  blobFileCount: number;
  blobBytesOnDisk: number;
  stagingBytes: number;
  stagingFileCount: number;
  contentTotal: number;
  ingestPeak: number;
  peakRemaining: number;
  /** 被可见版本引用的磁盘载荷字节（按磁盘实际大小） */
  liveBlobBytes: number;
  /** 仅被活跃租约（如进行中的恢复）固定的载荷字节 */
  leasePinnedBytes: number;
  /** 既无可见版本引用、也无租约固定的载荷字节（淘汰未回收 + 孤儿） */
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

  for (const b of scan.blobs) {
    if (visible.has(b.hash)) liveBlobBytes += b.size;
    else if (pinned.has(b.hash)) leasePinnedBytes += b.size;
    else {
      garbageBytes += b.size;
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
