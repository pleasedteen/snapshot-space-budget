import { existsSync, mkdirSync, rmSync, statSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  loadMeta,
  resolvePaths,
  withMetaLock,
} from './library.js';
import {
  PARTIAL_PREFIX,
  copyAndHash,
  nowIso,
  randomId,
  sleepMs,
  stagingFileName,
  toPosixRelative,
  walkRegularFiles,
} from './fs-util.js';
import { planEviction, peakUsedBytes, scanContent } from './capacity.js';
import { verifyBlob } from './integrity.js';
import { SnapshotError } from './types.js';
import type {
  FileEntry,
  SaveOptions,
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
 * 并发模型（相对旧版的关键变化）：
 * - **不再持有全局 save.lock**。多个保存进程可以同时读源、写暂存、提交。
 * - 入库峰值由“磁盘实际内容 + 活跃保存租约的预留字节”共同构成：
 *   每个文件写入前在同一元数据事务中**原子预扣**其原始字节数（reservedBytes），
 *   写入完成后（暂存副本已在盘上）再在同一事务里归还预留并登记哈希。
 *   正在写的部分文件以 `.partial-` 命名且不计入扫描，由预留字节精确代表；
 *   这样无论多少个保存并发，正式载荷 + 已完成暂存 + 正在写入的预留
 *   始终不超过同一个 ingestPeak，且同一份字节不会被重复计数。
 * - 保存可以在写完部分暂存后暂停（`pauseAfterBytes`）：暂停期间不持有任何锁，
 *   只保留 save 租约与 chemin 暂存；只要剩余额度够，其他保存可以照常读源、写入并提交。
 *
 * 其他不变量：
 * 1. 版本与淘汰只在最后一次元数据原子发布中同时生效；此前任何失败都不改 versions。
 * 2. 新内容先落暂存并哈希，容量规划通过后才提升为正式载荷；
 *    复用已有载荷前必须通过 sha256 + 字节数完整性校验，损坏则用源字节修复。
 * 3. 提交在元数据锁内以“提交时最新的可见版本集合”为基准：
 *    seq 按实际提交顺序递增，淘汰按最旧优先取满足历史容量的最少前缀，
 *    新版本与本次淘汰在同一次原子发布中生效。
 */
export function runSave(root: string, sourceDir: string, options: SaveOptions = {}): SaveReport {
  const p = resolvePaths(root);
  const meta0 = loadMeta(root); // 未初始化会抛 NOT_INITIALIZED

  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new SnapshotError('BAD_SOURCE', `源目录不存在或不是目录: ${sourceDir}`);
  }
  const sourceAbs = sourceDir;

  const saveId = `save-${randomId()}`;
  const stagingDir = join(p.stagingDir, saveId);

  let leaseId: string | null = null;
  let stagedBytes = 0;
  const staged: StagedFile[] = [];
  let reusedBlobs = 0;
  let newBlobs = 0;
  let repairedBlobs = 0;

  try {
    // 1) 先注册保存租约（含 saveId），再创建暂存目录：
    //    这样并发 GC 一旦扫描到 staging/<saveId>，租约必已存在并保护它。
    //    注意：这里不主动回收死租约（那是 GC 的职责）；死租约的预留也会被
    //    额度计算忽略，其残留暂存按磁盘字节计入，因此不会阻塞新的保存。
    const lease = withMetaLock(root, (meta) => {
      const id = `lease-${randomId()}`;
      meta.leases.push({
        id,
        kind: 'save',
        pid: process.pid,
        createdAt: nowIso(),
        blobs: [],
        saveId,
        reservedBytes: 0,
      });
      return { id };
    });
    leaseId = lease.id;

    rmSync(stagingDir, { recursive: true, force: true });
    mkdirSync(stagingDir, { recursive: true });

    // 2) 枚举源目录普通文件（排序保证确定性）
    const absFiles = walkRegularFiles(sourceAbs);
    const logicalBytes = absFiles.reduce((sum, f) => sum + statSync(f).size, 0);

    // 3) 逐文件：原子预扣峰值额度 -> 写 `.partial-` 暂存 -> 同一事务归还预留并登记 -> 暂停点
    let paused = false;
    for (let i = 0; i < absFiles.length; i++) {
      const abs = absFiles[i];
      const rel = toPosixRelative(sourceAbs, abs);
      const srcSize = statSync(abs).size;

      reservePeak(root, leaseId, srcSize, rel);

      const stageName = stagingFileName(i, rel);
      const finalPath = join(stagingDir, stageName);
      const partialPath = join(stagingDir, `${PARTIAL_PREFIX}${stageName}`);
      const { hash, size } = copyAndHash(abs, partialPath);

      // 完成写入：先在元数据事务内把 partial 改名为正式暂存名，
      // 再归还预留并登记哈希。整个过程持有元数据锁，其他保存的额度检查
      // 不会观察到“预留已释放但暂存未计入”的空窗。
      withMetaLock(root, (meta) => {
        renameSync(partialPath, finalPath);
        const leaseNow = meta.leases.find((l) => l.id === leaseId);
        if (leaseNow) {
          leaseNow.reservedBytes = Math.max(0, (leaseNow.reservedBytes ?? 0) - size);
          if (!leaseNow.blobs.includes(hash)) leaseNow.blobs.push(hash);
        }
      });
      stagedBytes += size;
      staged.push({ entry: { path: rel, hash, size }, stagePath: finalPath });

      // 故障注入：模拟暂存中途被 kill -9（留下暂存文件与死租约/残留预留）
      if (options.fault === 'crash-mid-stage' && i === 0) {
        process.kill(process.pid, 'SIGKILL');
        // 若信号被拦截则不应继续
        throw new Error('fault injection did not terminate');
      }

      // 暂停点：已完成至少 pauseAfterBytes 的暂存后（若指定）暂停。
      // 暂停期间不持任何锁；租约与位于 staging 的副本保护这些字节不被 GC 回收。
      if (!paused && options.pauseAfterBytes !== undefined && stagedBytes >= options.pauseAfterBytes) {
        paused = true;
        pauseLoop(options.pauseBarrier, options.pauseMs ?? 60_000);
      }
    }

    // 4) 历史容量规划（此时尚未提升任何新载荷，失败只需清理暂存）
    const planningMeta = loadMeta(root);
    const plan = planEviction(planningMeta, staged.map((s) => s.entry), planningMeta.config.historyCapacity);
    if (!plan.ok) {
      throw new SnapshotError(
        'HISTORY_EXCEEDED',
        `历史容量不足：新版本自身去重内容为 ${plan.newVersionBytes} B，超过历史容量 ${planningMeta.config.historyCapacity} B；` +
          `即使淘汰全部旧版本也无法容纳。原有版本全部保留，本次保存中止。`,
        { newVersionBytes: plan.newVersionBytes, historyCapacity: planningMeta.config.historyCapacity },
      );
    }

    // 5) 提升暂存为内容寻址载荷；复用前强制完整性校验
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
        // 已有载荷损坏：不允许复用，用刚从源目录得到的完好字节替换修复。
        // 并发修复同一哈希时目标可能已被别的保存删除，容忍 ENOENT。
        try { unlinkSync(dest); } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        repairedBlobs++;
      } else {
        newBlobs++;
      }
      mkdirSync(destDir, { recursive: true });
      renameSync(item.stagePath, dest); // 同一库文件系统内原子改名
    }

    // 故障注入：模拟提交前被 kill -9（载荷已提升、租约仍在、版本未发布）
    if (options.fault === 'crash-before-commit') {
      process.kill(process.pid, 'SIGKILL');
      throw new Error('fault injection did not terminate');
    }

    // 6) 原子提交：新版本与“本次淘汰”在同一次元数据发布中同时生效。
    //    以提交瞬间的最新可见版本集合为准（并发保存可能已提交其他版本）。
    const message = options.message?.trim() || `快照 ${nowIso().replace('T', ' ').slice(0, 19)}`;
    const committed = withMetaLock(root, (meta) => {
      // 淘汰规划必须基于本次提交时最新的可见版本集合
      const finalPlan = planEviction(meta, staged.map((s) => s.entry), meta.config.historyCapacity);
      if (!finalPlan.ok) {
        throw new SnapshotError(
          'HISTORY_EXCEEDED',
          `历史容量不足：新版本自身为 ${finalPlan.newVersionBytes} B，超过容量 ${meta.config.historyCapacity} B。`,
          { newVersionBytes: finalPlan.newVersionBytes, historyCapacity: meta.config.historyCapacity },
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
      historyCapacity: meta0.config.historyCapacity,
      ingestPeak: meta0.config.ingestPeak,
      contentBytesAfter: afterScan.contentTotal,
      evicted: committed.evicted.map((v) => ({ seq: v.seq, id: v.id, message: v.message })),
      reusedBlobs,
      newBlobs,
      repairedBlobs,
    };
  } catch (err) {
    // 失败清理：删除本保存暂存；撤销租约（同时释放其残留预留）。版本状态从未被修改。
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
  }
}

/**
 * 原子预扣入库峰值额度：在元数据事务内检查
 * “正式载荷 + 已完成暂存 + 所有保存预留 + 本文件字节”是否 ≤ ingestPeak，
 * 通过则把本文件字节记入本保存租约的 reservedBytes。
 */
function reservePeak(root: string, leaseId: string, incomingBytes: number, rel: string): void {
  withMetaLock(root, (meta) => {
    const used = peakUsedBytes(root, meta);
    const projected = used + incomingBytes;
    if (projected > meta.config.ingestPeak) {
      throw new SnapshotError(
        'PEAK_EXCEEDED',
        `入库峰值不足：内容区（正式载荷 + 暂存 + 未落盘预留）已占 ${used} B，本文件 ${rel} 为 ${incomingBytes} B，` +
          `合计 ${projected} B 超过入库峰值 ${meta.config.ingestPeak} B。` +
          `可先执行 gc 回收已淘汰但未回收的载荷或等待其他保存完成，或调大 ingestPeak 后重试；本次保存未产生新版本。`,
        {
          currentContentBytes: used,
          incomingBytes,
          projectedBytes: projected,
          ingestPeak: meta.config.ingestPeak,
          file: rel,
        },
      );
    }
    const lease = meta.leases.find((l) => l.id === leaseId);
    if (lease) lease.reservedBytes = (lease.reservedBytes ?? 0) + incomingBytes;
  });
}

/** 暂停循环：屏障文件出现即继续；否则最多等待 timeoutMs。 */
function pauseLoop(barrier: string | undefined, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (barrier && existsSync(barrier)) return;
    sleepMs(50);
  }
}
