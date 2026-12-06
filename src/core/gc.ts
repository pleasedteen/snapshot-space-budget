import { rmSync, unlinkSync, readdirSync, rmdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePaths, withMetaLock, loadMeta } from './library.js';
import { leaseBlobSet, scanContent, visibleBlobMap } from './capacity.js';
import { reapDeadLeases } from './leases.js';
import { nowIso, pausePoint } from './fs-util.js';
import type { GcReport, LibraryMeta } from './types.js';

export interface GcOptions {
  dryRun?: boolean;
  /** 测试用：列完候选、开始删除前的确定性暂停点 */
  holdMs?: number;
  holdBarrier?: string;
}

interface StagingCandidate {
  name: string;
  full: string;
  isDirectory: boolean;
  bytes: number;
}

/** 按当前元数据计算根集合（可见版本 ∪ 活跃租约）与活跃 save 暂存 ID。 */
function currentRoots(meta: LibraryMeta): { roots: Set<string>; activeSaveIds: Set<string> } {
  const roots = new Set<string>(visibleBlobMap(meta).keys());
  for (const h of leaseBlobSet(meta)) roots.add(h);
  const activeSaveIds = new Set(
    meta.leases.filter((l) => l.kind === 'save' && l.saveId).map((l) => l.saveId as string),
  );
  return { roots, activeSaveIds };
}

/**
 * 回收不再使用的内容。
 *
 * 分三阶段，保证与并发 save/restore 的安全交错：
 *
 * 1. 候选阶段（持有元数据锁）：reap 死租约，按“当时的”根集合
 *    （所有可见版本引用的哈希 ∪ 所有活跃租约固定的哈希）扫描内容区，
 *    列出待删载荷与暂存候选并落定。随后释放元数据锁。
 * 2. 暂停点（不持任何锁）：其他进程（例如卡在暂存复制后的 save）此时可以
 *    正常获取元数据锁完成提交。
 * 3. 删除阶段（不持长锁）：逐个候选**重新加载最新元数据做二次确认**——
 *    暂停期间新提交的版本、新建立的租约所固定的载荷一律保留；
 *    只有仍不在根集合中的文件才真正 unlink，因此只统计/报告实际删掉的字节。
 *    最后再用一次元数据事务写入 GC 报告。
 *
 * 不变量：进行中的 save 先注册租约（含 saveId 与逐文件哈希）再落暂存，
 * 所以它的 staging/<saveId> 与暂存哈希在任何阶段都受根集合保护。
 *
 * `dryRun` 只统计不删除（暂停点同样生效，用于并发编排）。
 */
export function runGc(root: string, options: GcOptions = {}): GcReport {
  const dryRun = options.dryRun === true;
  const p = resolvePaths(root);

  // ---- 阶段 1：元数据锁内确定根集合与候选清单 -----------------------------
  const plan = withMetaLock(root, (meta) => {
    const reapedDeadLeases = reapDeadLeases(meta);
    const { roots, activeSaveIds } = currentRoots(meta);
    const scan = scanContent(root);

    const blobCandidates = scan.blobs.filter((b) => !roots.has(b.hash));

    const stagingCandidates: StagingCandidate[] = [];
    if (existsDir(p.stagingDir)) {
      for (const ent of readdirSync(p.stagingDir, { withFileTypes: true })) {
        const full = join(p.stagingDir, ent.name);
        if (ent.isDirectory()) {
          if (activeSaveIds.has(ent.name)) continue; // 进行中的保存：整目录保留
          stagingCandidates.push({ name: ent.name, full, isDirectory: true, bytes: dirStatBytes(full) });
        } else if (ent.isFile()) {
          stagingCandidates.push({ name: ent.name, full, isDirectory: false, bytes: statSize(full) });
        }
      }
    }

    return {
      reapedDeadLeases,
      blobCandidates: blobCandidates.map((b) => ({ path: b.path, hash: b.hash, size: b.size })),
      // 候选阶段就被根（可见版本 + 活跃租约）保留的载荷
      keptRootedAtPlan: scan.blobs.length - blobCandidates.length,
      stagingCandidates,
    };
  });

  // ---- 阶段 2：候选落定后暂停（不持锁），并发 save 可在此期间提交 ----------
  pausePoint({ holdMs: options.holdMs, holdBarrier: options.holdBarrier });

  // ---- 阶段 3：逐候选二次确认后删除 ---------------------------------------
  let removedBlobs = 0;
  let removedBlobBytes = 0;
  // 候选阶段已被根保留的；删除阶段若候选被新根“救回”，再累加
  let keptRootedBlobs = plan.keptRootedAtPlan;
  let removedStagingItems = 0;
  let removedStagingBytes = 0;

  /** 重新读取最新元数据（原子发布，不会读到半截状态）。 */
  const fresh = (): LibraryMeta => loadMeta(root);

  for (const cand of plan.blobCandidates) {
    // 二次确认：暂停期间可能已有 save 提交并引用（复用）了这份载荷
    const { roots } = currentRoots(fresh());
    if (roots.has(cand.hash)) {
      // 仍在盘上才计入“被根保留”；已被其他方式移除的候选两边都不计
      if (existsFile(cand.path)) keptRootedBlobs++;
      continue;
    }
    if (dryRun) {
      // 预演：以二次确认后的最新状态统计，但不删除
      if (existsFile(cand.path)) {
        removedBlobs++;
        removedBlobBytes += cand.size;
      }
      continue;
    }
    try {
      unlinkSync(cand.path);
      removedBlobs++;
      removedBlobBytes += cand.size; // 只报告实际删掉的字节
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; // 已被并发回收
      throw err;
    }
  }

  for (const cand of plan.stagingCandidates) {
    const { activeSaveIds } = currentRoots(fresh());
    if (cand.isDirectory && activeSaveIds.has(cand.name)) {
      // 暂停期间出现了同 ID 的活跃 save 租约：保留正在使用的暂存
      continue;
    }
    if (dryRun) {
      if (existsPath(cand.full)) {
        removedStagingItems++;
        removedStagingBytes += cand.bytes;
      }
      continue;
    }
    if (!existsPath(cand.full)) continue;
    if (cand.isDirectory) {
      rmSync(cand.full, { recursive: true, force: true });
    } else {
      try {
        unlinkSync(cand.full);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    removedStagingItems++;
    removedStagingBytes += cand.bytes;
  }

  if (!dryRun) pruneEmptyShards(p.blobsDir);

  // ---- 阶段 4：元数据事务内记录 GC 结果 ------------------------------------
  const report: GcReport = {
    ok: true,
    dryRun,
    reapedDeadLeases: plan.reapedDeadLeases,
    removedBlobs,
    removedBlobBytes,
    removedStagingItems,
    removedStagingBytes,
    keptRootedBlobs,
  };
  withMetaLock(root, (meta) => {
    meta.lastGcAt = nowIso();
    meta.lastGc = report;
  });
  return report;
}

function existsDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function existsFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function existsPath(path: string): boolean {
  try {
    statSync(path);
    return true;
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
