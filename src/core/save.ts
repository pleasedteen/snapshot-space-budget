import { existsSync, mkdirSync, rmSync, statSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  acquireLock,
  loadMeta,
  resolvePaths,
  withMetaLock,
  requireLibraryId,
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
import { writeOutboxEntry } from './outbox.js';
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

    // 3) 逐文件：峰值预检 -> 落暂存（边复制边哈希）-> 登记租约哈希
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

      // 在提升载荷之前把哈希加入租约，保证并发 GC 不会删掉它
      addLeaseBlob(root, leaseId, hash);

      // 故障注入：模拟暂存中途被 kill -9（留下暂存文件与死锁/死租约）
      if (options.fault === 'crash-mid-stage' && i === 0) {
        process.kill(process.pid, 'SIGKILL');
        // 若信号被拦截则不应继续
        throw new Error('fault injection did not terminate');
      }
    }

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
        // 已有载荷损坏：不允许复用，用刚从源目录得到的完好字节替换修复
        unlinkSync(dest);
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
      const createdAt = nowIso();
      const version: VersionRecord = {
        seq,
        id: `ver-${randomId()}`,
        message,
        createdAt,
        files: staged.map((s) => s.entry),
      };

      const victimSeqs = new Set(finalPlan.evict.map((v) => v.seq));
      // 保留被淘汰版本的完整记录：备份盘要能恢复“本班任一次完整保存”，
      // 即使该版本之后已被淘汰，其清单也必须随保存帧离开主库。
      const evictedRecords = finalPlan.evict.map((v) => ({ ...v }));
      const newEvictionLogs = finalPlan.evict.map((victim) => ({
        seq: victim.seq,
        versionId: victim.id,
        message: victim.message,
        evictedAt: createdAt,
        reason: 'history-capacity' as const,
      }));

      const visibleAfter = [...meta.versions.filter((v) => !victimSeqs.has(v.seq)), version].map((v) => ({ ...v }));
      const nextSeqAfter = seq + 1;

      // 仅在已登记离线备份盘时才写待发记录：
      // 待发记录先于元数据发布原子落盘，只要本次提交对外可见，outbox 中就必有其记录，
      // 未送走前 GC 不得删除相关载荷。未配置灾备的库行为与原来完全一致（outbox 为空）。
      if (meta.backup) {
        writeOutboxEntry(root, {
          libraryId: requireLibraryId(meta),
          seq,
          version,
          visibleAfter,
          evicted: evictedRecords,
          evictions: newEvictionLogs,
          nextSeqAfter,
          config: { ...meta.config },
          createdAt,
        });
      }

      for (const log of newEvictionLogs) meta.evictions.push(log);
      // 淘汰与新版本同时出现在这一次原子写中
      meta.versions = meta.versions.filter((v) => !victimSeqs.has(v.seq));
      meta.versions.push(version);
      meta.nextSeq = nextSeqAfter;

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
    };
  } catch (err) {
    // 失败清理：删除本保存暂存；撤销租约。版本状态从未被修改。
    // 若待发记录已写而元数据未发布（极小窗口内崩溃/抛错），它会成为孤儿记录，
    // 由下一次 backup sync 的对账（reconcileOutbox）按 library.json 核对后丢弃。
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

function addLeaseBlob(root: string, leaseId: string, hash: string): void {
  withMetaLock(root, (meta) => {
    const lease = meta.leases.find((l) => l.id === leaseId);
    if (lease && !lease.blobs.includes(hash)) lease.blobs.push(hash);
  });
}
