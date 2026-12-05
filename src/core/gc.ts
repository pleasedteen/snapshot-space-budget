import { rmSync, unlinkSync, readdirSync, rmdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolvePaths, withMetaLock } from './library.js';
import { leaseBlobSet, scanContent, visibleBlobMap } from './capacity.js';
import { reapDeadLeases } from './leases.js';
import { isPidAlive, nowIso } from './fs-util.js';
import { restoreClaimLockPath } from './restore-publish.js';
import type { GcReport, Lease } from './types.js';

/**
 * 回收不再使用的内容。
 *
 * 根集合 = 所有可见版本引用的哈希 ∪ 所有活跃租约固定的哈希
 * （进行中的保存已提升载荷、进行中的恢复固定的版本，包括已被淘汰的版本）。
 * 不在根集合中的 blobs/ 文件删除；staging/ 下不属于活跃 save 租约的目录/散文件删除
 * （含强制终止留下的暂存）。先在元数据锁内确定根与清单并完成删除，
 * 因此与并发保存/恢复之间不存在“根集合快照过期”的窗口。
 *
 * 恢复半成品（库外、目标同级）的崩溃清理遵循“归属明确才动”：
 * - 死 restore 租约记录的临时目录/目标仲裁锁：持有者进程已死，回收；
 * - 活跃 restore 租约（含故意暂停的恢复）：一律保留，恢复仍在进行；
 * - 磁盘上存在但没有任何租约记录的同名恢复对象：归属不明，保守保留；
 * - 已发布目标目录：永远不在 GC 清理范围。
 *
 * `dryRun` 只统计不删除。
 */
export function runGc(root: string, options: { dryRun?: boolean } = {}): GcReport {
  const dryRun = options.dryRun === true;
  const p = resolvePaths(root);

  return withMetaLock(root, (meta) => {
    // ---- 恢复半成品回收（必须在 reapDeadLeases 之前：先记下死/活租约归属） ----
    const deadRestoreLeases = meta.leases.filter((l) => l.kind === 'restore' && !isPidAlive(l.pid));
    const liveRestoreLeases = new Set(
      meta.leases.filter((l) => l.kind === 'restore' && isPidAlive(l.pid)).map((l) => l.id),
    );
    const restoreReclaim = collectRestoreArtifacts(meta.leases, deadRestoreLeases, liveRestoreLeases);

    let removedRestoreTmp = 0;
    let removedRestoreTmpBytes = 0;
    let removedRestoreClaimLocks = 0;
    let keptUnknownRestoreArtifacts = 0;

    // 归属明确的死恢复临时目录（库外）
    for (const item of restoreReclaim.tmpDirs) {
      if (!existsSync(item.path)) continue;
      removedRestoreTmpBytes += item.bytes;
      removedRestoreTmp++;
      if (!dryRun) rmSync(item.path, { recursive: true, force: true });
    }
    // 失效的目标仲裁锁（持有者已死）
    for (const lockPath of restoreReclaim.claimLocks) {
      if (!existsSync(lockPath)) continue;
      removedRestoreClaimLocks++;
      if (!dryRun) {
        try { unlinkSync(lockPath); } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      }
    }
    // 归属不明的同名恢复半成品：只统计、保留
    keptUnknownRestoreArtifacts = restoreReclaim.unknownTmpDirs.length;

    // dry-run 只统计可回收的死租约数量，绝不修改元数据（保证“只报告不删除/不改账”）；
    // 真正回收时才过滤掉死租约并随本次元数据事务一起发布。
    const reapedDeadLeases = dryRun
      ? meta.leases.filter((l) => !isPidAlive(l.pid)).length
      : reapDeadLeases(meta);

    const roots = new Set<string>(visibleBlobMap(meta).keys());
    for (const h of leaseBlobSet(meta)) roots.add(h);

    const scan = scanContent(root);

    // ---- 载荷回收 ----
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
      removedRestoreTmp,
      removedRestoreTmpBytes,
      removedRestoreClaimLocks,
      keptUnknownRestoreArtifacts,
    };
    // dry-run 不产生任何元数据变更（withMetaLock 仍会重写文件，故这里跳过账本字段更新）
    if (!dryRun) {
      meta.lastGcAt = nowIso();
      meta.lastGc = report;
    }
    return report;
  });
}

interface RestoreArtifactPlan {
  tmpDirs: Array<{ path: string; bytes: number }>;
  claimLocks: string[];
  unknownTmpDirs: string[];
}

/**
 * 按租约归属规划恢复半成品回收。
 * 仅当磁盘对象能对应到“持有者已死的 restore 租约”时才纳入删除；
 * 活跃恢复固定的对象不进入清单；无租约可考的同名对象标记为归属不明并保留。
 */
function collectRestoreArtifacts(
  allLeases: Lease[],
  deadRestoreLeases: Lease[],
  liveRestoreLeaseIds: Set<string>,
): RestoreArtifactPlan {
  const tmpDirs: Array<{ path: string; bytes: number }> = [];
  const claimLocks: string[] = [];
  const knownTmpPaths = new Set<string>();
  const unknownTmpDirs: string[] = [];

  // 1) 死 restore 租约：其临时目录与仲裁锁归属明确，纳入回收
  const allTmpParents = new Set<string>();
  for (const lease of allLeases) {
    if (lease.kind === 'restore' && lease.tmpDir) allTmpParents.add(dirname(lease.tmpDir));
  }
  for (const lease of deadRestoreLeases) {
    if (lease.tmpDir) {
      knownTmpPaths.add(lease.tmpDir);
      tmpDirs.push({ path: lease.tmpDir, bytes: dirStatBytesSafe(lease.tmpDir) });
      allTmpParents.add(dirname(lease.tmpDir));
    }
    if (lease.target) claimLocks.push(restoreClaimLockPath(lease.target));
  }

  // 2) 在所有恢复临时目录的同级目录里，扫描“归属不明”的同名恢复半成品。
  //    扫描范围来自库内已知的恢复父目录（活跃/死租约都登记），避免无界扫描库外文件系统。
  //    活跃恢复正在使用的临时目录（其租约仍存活）与已登记的死恢复目录都不算不明。
  const liveTmpPaths = new Set<string>();
  for (const lease of allLeases) {
    if (lease.kind === 'restore' && liveRestoreLeaseIds.has(lease.id) && lease.tmpDir) {
      liveTmpPaths.add(lease.tmpDir);
    }
  }
  for (const parent of allTmpParents) {
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name.startsWith('.') || !ent.name.includes('.restore-lease-') || !ent.name.endsWith('-tmp')) {
        continue;
      }
      const full = join(parent, ent.name);
      if (knownTmpPaths.has(full) || liveTmpPaths.has(full)) continue;
      unknownTmpDirs.push(full);
    }
  }

  return { tmpDirs, claimLocks, unknownTmpDirs };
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

function dirStatBytesSafe(dir: string): number {
  if (!existsSync(dir)) return 0;
  return dirStatBytes(dir);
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
