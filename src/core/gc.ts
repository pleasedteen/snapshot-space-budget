import { rmSync, unlinkSync, readdirSync, rmdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePaths, withMetaLock } from './library.js';
import { leaseBlobSet, scanContent, visibleBlobMap } from './capacity.js';
import { reapDeadLeases } from './leases.js';
import { activeTaskBlobSet } from './tasks.js';
import { nowIso } from './fs-util.js';
import type { GcReport } from './types.js';

/**
 * 回收不再使用的内容。
 *
 * 根集合 = 所有可见版本引用的哈希 ∪ 所有活跃租约固定的哈希
 * （进行中的保存已提升载荷、进行中的恢复固定的版本，包括已被淘汰的版本）
 * ∪ 所有 active 状态恢复任务固定的哈希（跨强杀续跑，保护不依赖进程 PID）。
 * 不在根集合中的 blobs/ 文件删除；staging/ 下不属于活跃 save 租约的目录/散文件删除
 * （含强制终止留下的暂存）。任务工作目录 tasks/<id>/work 由任务子系统自行管理
 * （取消时清理、发布时 rename），GC 不触碰。先在元数据锁内确定根与清单并完成删除，
 * 因此与并发保存/恢复/任务创建之间不存在“根集合快照过期”的窗口。
 *
 * `dryRun` 只统计不删除。
 */
export function runGc(root: string, options: { dryRun?: boolean } = {}): GcReport {
  const dryRun = options.dryRun === true;
  const p = resolvePaths(root);

  return withMetaLock(root, (meta) => {
    const reapedDeadLeases = reapDeadLeases(meta);

    const roots = new Set<string>(visibleBlobMap(meta).keys());
    for (const h of leaseBlobSet(meta)) roots.add(h);
    // 可续跑恢复任务：active 任务固定的版本即使已被淘汰，其载荷也必须保留；
    // 任务成功发布或取消后记录不再是 active，保护随之解除。
    for (const h of activeTaskBlobSet(root)) roots.add(h);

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
