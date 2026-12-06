import { rmSync, unlinkSync, readdirSync, rmdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePaths, withMetaLock } from './library.js';
import { leaseBlobSet, scanContent, visibleBlobMap } from './capacity.js';
import { reapDeadLeases } from './leases.js';
import { runPackGc } from './gc-packs.js';
import { nowIso } from './fs-util.js';
import type { GcFaultMode, GcReport } from './types.js';

/**
 * 回收不再使用的内容。
 *
 * 根集合 = 所有可见版本引用的哈希 ∪ 所有活跃租约固定的哈希
 * （进行中的保存已提升载荷、进行中的恢复固定的版本，包括已被淘汰的版本）。
 * - 扁平布局：不在根集合中的 blobs/ 文件直接删除；
 * - pack 布局：整卷无主则删卷，混合卷在峰值余量约束下增量搬运压缩，
 *   进度写日志、可被强杀后续跑（见 gc-packs.ts）；
 * - staging/ 下不属于活跃 save 租约的目录/散文件删除（含强制终止留下的暂存）。
 * 先在元数据锁内确定根与清单并完成删除，因此与并发保存/恢复之间不存在“根集合快照过期”的窗口。
 *
 * `dryRun` 只统计不删除。
 */
export function runGc(
  root: string,
  options: { dryRun?: boolean; fault?: GcFaultMode; faultAfterJobs?: number } = {},
): GcReport {
  const dryRun = options.dryRun === true;
  const p = resolvePaths(root);

  return withMetaLock(root, (meta) => {
    const reapedDeadLeases = reapDeadLeases(meta);

    const roots = new Set<string>(visibleBlobMap(meta).keys());
    for (const h of leaseBlobSet(meta)) roots.add(h);

    const scan = scanContent(root);

    // ---- 扁平载荷回收（blobs/ab/<hash>） ----
    let removedBlobs = 0;
    let removedBlobBytes = 0;
    let keptRootedBlobs = 0;
    const blobDeletions: string[] = [];

    for (const b of scan.blobs) {
      if (roots.has(b.hash)) {
        keptRootedBlobs++;
        continue;
      }
      blobDeletions.push(b.path);
      removedBlobBytes += b.size;
    }
    if (!dryRun) {
      for (const file of blobDeletions) {
        try {
          unlinkSync(file);
          removedBlobs++;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      }
      pruneEmptyShards(p.blobsDir);
    } else {
      removedBlobs = blobDeletions.length;
    }

    // ---- pack 卷回收 / 压缩 Campaign（含峰值门控、日志续跑、故障注入） ----
    const packOutcome = runPackGc(root, meta, roots, {
      dryRun,
      fault: options.fault ?? 'none',
      faultAfterJobs: options.faultAfterJobs,
    });

    // ---- 暂存回收：仅保留活跃 save 租约对应的 staging/<saveId> ----
    const activeSaveIds = new Set(
      meta.leases.filter((l) => l.kind === 'save' && l.saveId).map((l) => l.saveId as string),
    );
    let removedStagingItems = 0;
    let removedStagingBytes = 0;

    if (existsDir(p.stagingDir)) {
      for (const ent of readdirSync(p.stagingDir, { withFileTypes: true })) {
        const full = join(p.stagingDir, ent.name);
        if (ent.isDirectory()) {
          if (activeSaveIds.has(ent.name)) continue; // 进行中的保存
          // 崩溃残留或失败保存残留：整目录回收
          const bytes = dirStatBytes(full);
          removedStagingBytes += bytes;
          removedStagingItems++;
          if (!dryRun) rmSync(full, { recursive: true, force: true });
        } else if (ent.isFile()) {
          const bytes = statSize(full);
          removedStagingBytes += bytes;
          removedStagingItems++;
          if (!dryRun) {
            try { unlinkSync(full); } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
            }
          }
        }
      }
    }

    const report: GcReport = {
      ok: true,
      dryRun,
      reapedDeadLeases,
      removedBlobs,
      removedBlobBytes,
      removedStagingItems,
      removedStagingBytes,
      keptRootedBlobs,
      removedPacks: packOutcome.removedPacks,
      removedPackBytes: packOutcome.removedPackBytes,
      removedPackPayloadBytes: packOutcome.removedPackPayloadBytes,
      compactedPacks: packOutcome.compactedPacks,
      compactedGarbageBytes: packOutcome.compactedGarbageBytes,
      packTempCleanedBytes: packOutcome.packTempCleanedBytes,
      keptRootedPacks: packOutcome.keptRootedPacks,
      keptRootedPackEntries: packOutcome.keptRootedPackEntries,
      compaction: packOutcome.compaction,
    };
    meta.lastGcAt = nowIso();
    meta.lastGc = report;
    return report;
  });
}

function existsDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function statSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

function dirStatBytes(dir: string): number {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let ents: import('node:fs').Dirent[];
    try {
      ents = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      const full = join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) total += statSize(full);
    }
  }
  return total;
}

/** 删除 blobs 下变空的两级分片目录（自底向上）。 */
function pruneEmptyShards(blobsDir: string): void {
  let shards: import('node:fs').Dirent[];
  try {
    shards = readdirSync(blobsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const shard of shards) {
    if (!shard.isDirectory()) continue;
    const shardDir = join(blobsDir, shard.name);
    try {
      const remaining = readdirSync(shardDir);
      if (remaining.length === 0) rmdirSync(shardDir);
    } catch {
      /* 目录非空或已消失 */
    }
  }
}
