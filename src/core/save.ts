import { existsSync, mkdirSync, rmSync, statSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  acquireLock,
  loadMeta,
  resolvePaths,
  withMetaLock,
} from './library.js';
import {
  copyAndHash,
  nowIso,
  randomId,
  stagingFileName,
  toPosixRelative,
  walkRegularFiles,
} from './fs-util.js';
import { planEviction, scanContent } from './capacity.js';
import { verifyBlob } from './integrity.js';
import {
  buildLocationIndex,
  createLocationVerifier,
  nextPackSeq,
  writePackFromStageFiles,
} from './pack-store.js';
import { SnapshotError } from './types.js';
import type {
  FileEntry,
  FaultMode,
  SaveReport,
  VersionRecord,
} from './types.js';

interface StagedFile {
  entry: FileEntry;
  stagePath: string;
}

/**
 * 执行一次保存。
 *
 * 关键不变量：
 * 1. 版本与淘汰只在最后一次元数据原子发布中同时生效；此前任何失败都不改 versions。
 * 2. 每个暂存文件写入前按“内容区物理字节 + 本文件原始字节”做入库峰值预检，
 *    扫描口径包含既有载荷、已淘汰未回收载荷与全部暂存副本。
 * 3. 新内容先落暂存并哈希，容量规划通过后才提升为正式载荷；
 *    复用已有载荷前必须通过 sha256 + 字节数完整性校验，损坏则用源字节修复。
 * 4. 整个保存持有 save.lock（保存之间串行），但不持有元数据锁做文件 I/O；
 *    恢复只持有租约，因此暂停的恢复不会阻塞保存。
 */
export function runSave(root: string, sourceDir: string, options: { message?: string; fault?: FaultMode } = {}): SaveReport {
  const p = resolvePaths(root);
  const meta0 = loadMeta(root); // 未初始化会抛 NOT_INITIALIZED
  const cfg = meta0.config;

  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new SnapshotError('BAD_SOURCE', `源目录不存在或不是目录: ${sourceDir}`);
  }
  const sourceAbs = statSync(sourceDir).isDirectory() ? sourceDir : sourceDir;

  const saveLock = acquireLock(p.saveLock, { timeoutMs: 30_000, label: '保存锁' });
  const saveId = `save-${randomId()}`;
  const stagingDir = join(p.stagingDir, saveId);

  let leaseId: string | null = null;
  const staged: StagedFile[] = [];
  let reusedBlobs = 0;
  let newBlobs = 0;
  let repairedBlobs = 0;

  try {
    // 1) 先注册保存租约（含 saveId），再创建暂存目录：
    //    这样并发 GC 一旦扫描到 staging/<saveId>，租约必已存在并保护它。
    const lease = withMetaLock(root, (meta) => {
      const id = `lease-${randomId()}`;
      meta.leases.push({
        id,
        kind: 'save',
        pid: process.pid,
        createdAt: nowIso(),
        blobs: [],
        saveId,
      });
      return { id };
    });
    leaseId = lease.id;

    rmSync(stagingDir, { recursive: true, force: true });
    mkdirSync(stagingDir, { recursive: true });

    // 2) 枚举源目录普通文件（排序保证确定性）
    const absFiles = walkRegularFiles(sourceAbs);
    const logicalBytes = absFiles.reduce((sum, f) => sum + statSync(f).size, 0);

    // 3) 逐文件：峰值预检 -> 落暂存（边复制边哈希）
    for (let i = 0; i < absFiles.length; i++) {
      const abs = absFiles[i];
      const rel = toPosixRelative(sourceAbs, abs);
      const srcSize = statSync(abs).size;

      // 入库峰值全程约束：当前内容区每份物理副本按原始字节计，
      // 加上本文件即将落盘的一份暂存副本。
      const before = scanContent(root);
      if (before.contentTotal + srcSize > cfg.ingestPeak) {
        throw new SnapshotError(
          'PEAK_EXCEEDED',
          `入库峰值不足：当前内容区已占 ${before.contentTotal} B，本文件 ${rel} 为 ${srcSize} B，` +
            `合计 ${before.contentTotal + srcSize} B 超过入库峰值 ${cfg.ingestPeak} B。` +
            `可先执行 gc 回收已淘汰但未回收的载荷，或调大 ingestPeak 后重试；本次保存未产生新版本。`,
          {
            currentContentBytes: before.contentTotal,
            incomingBytes: srcSize,
            projectedBytes: before.contentTotal + srcSize,
            ingestPeak: cfg.ingestPeak,
            file: rel,
          },
        );
      }

      const stagePath = join(stagingDir, stagingFileName(i, rel));
      const { hash, size } = copyAndHash(abs, stagePath);
      const entry: FileEntry = { path: rel, hash, size };
      staged.push({ entry, stagePath });

      // 故障注入：模拟暂存中途被 kill -9（留下暂存文件与死锁/死租约）
      if (options.fault === 'crash-mid-stage' && i === 0) {
        process.kill(process.pid, 'SIGKILL');
        // 若信号被拦截则不应继续
        throw new Error('fault injection did not terminate');
      }
    }

    // 暂存完成、提升正式载荷之前，把本次全部哈希一次性登记进保存租约，
    // 保证并发 GC 不会删掉即将提升/已提升的载荷（暂存目录本身由 saveId 租约保护）。
    addLeaseBlobs(root, leaseId, staged.map((s) => s.entry.hash));

    // 4) 历史容量规划（此时尚未提升任何新载荷，失败只需清理暂存）
    const planningMeta = loadMeta(root);
    const plan = planEviction(planningMeta, staged.map((s) => s.entry), cfg.historyCapacity);
    if (!plan.ok) {
      throw new SnapshotError(
        'HISTORY_EXCEEDED',
        `历史容量不足：新版本自身去重内容为 ${plan.newVersionBytes} B，超过历史容量 ${cfg.historyCapacity} B；` +
          `即使淘汰全部旧版本也无法容纳。原有版本全部保留，本次保存中止。`,
        { newVersionBytes: plan.newVersionBytes, historyCapacity: cfg.historyCapacity },
      );
    }

    // 5) 提升暂存为正式载荷；复用前强制完整性校验（flat / pack 两套物理布局同一规则）
    let packsCreated = 0;
    if (cfg.storage === 'pack') {
      const promoted = promotePackItems(root, staged, cfg.packTargetBytes);
      reusedBlobs += promoted.reused;
      newBlobs += promoted.new;
      repairedBlobs += promoted.repaired;
      packsCreated = promoted.packsCreated;
    } else {
      for (const item of staged) {
        const dest = join(p.blobsDir, item.entry.hash.slice(0, 2), item.entry.hash);
        const destDir = join(p.blobsDir, item.entry.hash.slice(0, 2));
        if (existsSync(dest)) {
          const integrity = verifyBlob(root, item.entry.hash, item.entry.size);
          if (integrity.ok) {
            // 内容完好：复用共享载荷，删除本份暂存副本
            unlinkSync(item.stagePath);
            reusedBlobs++;
            continue;
          }
          // 已有载荷损坏：不允许复用，用刚从源目录得到的完好字节替换修复
          unlinkSync(dest);
          repairedBlobs++;
        } else {
          newBlobs++;
        }
        mkdirSync(destDir, { recursive: true });
        renameSync(item.stagePath, dest); // 同一库文件系统内原子改名
      }
    }

    // 故障注入：模拟提交前被 kill -9（载荷已提升、租约仍在、版本未发布）
    if (options.fault === 'crash-before-commit') {
      process.kill(process.pid, 'SIGKILL');
      throw new Error('fault injection did not terminate');
    }

    // 6) 原子提交：新版本与“本次淘汰”在同一次元数据发布中同时生效
    const message = options.message?.trim() || `快照 ${nowIso().replace('T', ' ').slice(0, 19)}`;
    const committed = withMetaLock(root, (meta) => {
      // 防御性重新规划（save.lock 已串行化保存，versions 不会被其他保存改变）
      const finalPlan = planEviction(meta, staged.map((s) => s.entry), meta.config.historyCapacity);
      if (!finalPlan.ok) {
        throw new SnapshotError(
          'HISTORY_EXCEEDED',
          `历史容量不足：新版本自身为 ${finalPlan.newVersionBytes} B，超过容量 ${meta.config.historyCapacity} B。`,
        );
      }

      const seq = meta.nextSeq;
      const version: VersionRecord = {
        seq,
        id: `ver-${randomId()}`,
        message,
        createdAt: nowIso(),
        files: staged.map((s) => s.entry),
      };

      const victimSeqs = new Set(finalPlan.evict.map((v) => v.seq));
      for (const victim of finalPlan.evict) {
        meta.evictions.push({
          seq: victim.seq,
          versionId: victim.id,
          message: victim.message,
          evictedAt: nowIso(),
          reason: 'history-capacity',
        });
      }
      // 淘汰与新版本同时出现在这一次原子写中
      meta.versions = meta.versions.filter((v) => !victimSeqs.has(v.seq));
      meta.versions.push(version);
      meta.nextSeq = seq + 1;

      // 保存租约随提交完成而撤销（新载荷已被可见版本引用）
      meta.leases = meta.leases.filter((l) => l.id !== leaseId);

      return { version, evicted: finalPlan.evict, dedupAfter: finalPlan.dedupAfter };
    });

    // 7) 清理本保存暂存目录（正常情况下文件已全部移走/删除）
    rmSync(stagingDir, { recursive: true, force: true });

    const afterScan = scanContent(root);
    return {
      ok: true,
      seq: committed.version.seq,
      id: committed.version.id,
      message: committed.version.message,
      createdAt: committed.version.createdAt,
      fileCount: staged.length,
      logicalBytes,
      dedupBytesAfter: committed.dedupAfter,
      historyCapacity: cfg.historyCapacity,
      ingestPeak: cfg.ingestPeak,
      contentBytesAfter: afterScan.contentTotal,
      evicted: committed.evicted.map((v) => ({ seq: v.seq, id: v.id, message: v.message })),
      reusedBlobs,
      newBlobs,
      repairedBlobs,
      packsCreated,
      storage: cfg.storage,
    };
  } catch (err) {
    // 失败清理：删除本保存暂存；撤销租约。版本状态从未被修改。
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      /* 清理尽力而为 */
    }
    if (leaseId) {
      try {
        withMetaLock(root, (meta) => {
          meta.leases = meta.leases.filter((l) => l.id !== leaseId);
        });
      } catch {
        /* 元数据锁失败不掩盖原始错误；崩溃残留由 GC/重开处理 */
      }
    }
    throw err;
  } finally {
    saveLock.release();
  }
}

function addLeaseBlobs(root: string, leaseId: string, hashes: string[]): void {
  if (hashes.length === 0) return;
  withMetaLock(root, (meta) => {
    const lease = meta.leases.find((l) => l.id === leaseId);
    if (!lease) return;
    for (const h of hashes) {
      if (!lease.blobs.includes(h)) lease.blobs.push(h);
    }
  });
}

interface PackPromotionResult {
  reused: number;
  new: number;
  repaired: number;
  packsCreated: number;
}

/**
 * pack 布局下把暂存条目提升为卷内载荷。
 *
 * 与扁平布局同一套规则：
 * - 哈希已存在且复用前 sha256+大小校验通过 → 复用，删除本份暂存；
 * - 已存在但校验失败 → 不复用，用本次完好字节写入新卷修复（repaired）；
 * - 同一保存内跨路径的同内容条目只落一份卷数据，其余计复用；
 * - 新条目按 packTargetBytes 做条目边界分批，每批原子写成一个自描述卷；
 *   512 份 4 KiB、target=256 KiB 时恰好 8 个正式卷文件。
 */
function promotePackItems(root: string, items: StagedFile[], targetBytes: number): PackPromotionResult {
  const p = resolvePaths(root);
  const locationIndex = buildLocationIndex(p.blobsDir);
  // 复用前校验：同一卷只全量哈希巡检一次，多个条目复用同一卷时不重复计算
  const verifyAt = createLocationVerifier();

  let reused = 0;
  let fresh = 0;
  let repaired = 0;
  let packsCreated = 0;

  let batch: StagedFile[] = [];
  let batchBytes = 0;
  /** 当前尚未落卷的批次中已包含的哈希（同保存内去重）。 */
  const batchHashes = new Set<string>();

  const flushBatch = (): void => {
    if (batch.length === 0) return;
    const seq = nextPackSeq(p.blobsDir);
    const index = writePackFromStageFiles(
      p.blobsDir,
      seq,
      batch.map((it) => ({ hash: it.entry.hash, size: it.entry.size, stagePath: it.stagePath })),
    );
    packsCreated++;
    for (const e of index.entries) {
      locationIndex.set(e.hash, { kind: 'pack', hash: e.hash, size: e.size, pack: index, entry: e });
    }
    for (const it of batch) {
      try {
        unlinkSync(it.stagePath);
      } catch {
        /* 暂存清理在保存末尾还会整目录 rm */
      }
    }
    batch = [];
    batchBytes = 0;
    batchHashes.clear();
  };

  for (const item of items) {
    const hash = item.entry.hash;

    // 同批次内已有相同内容（跨路径重复）：第一份随卷落盘，其余复用
    if (batchHashes.has(hash)) {
      try {
        unlinkSync(item.stagePath);
      } catch {
        /* ignore */
      }
      reused++;
      continue;
    }

    const existing = locationIndex.get(hash);
    if (existing) {
      const integrity = verifyAt(existing, hash, item.entry.size);
      if (integrity.ok) {
        // 复用既有完好载荷（卷区间或扁平文件），删除本份暂存副本
        try {
          unlinkSync(item.stagePath);
        } catch {
          /* ignore */
        }
        reused++;
        continue;
      }
      // 复用前校验发现既有载荷损坏：不用它去重，用本次源字节写入新卷完成自愈
      repaired++;
    } else {
      fresh++;
    }

    // 按数据字节目标分批（单条超大载荷独占一卷，不在条目中间拆分）
    if (batch.length > 0 && batchBytes + item.entry.size > targetBytes) {
      flushBatch();
    }
    batch.push(item);
    batchBytes += item.entry.size;
    batchHashes.add(hash);
  }
  flushBatch();

  return { reused, new: fresh, repaired, packsCreated };
}
