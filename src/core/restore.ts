import { existsSync, mkdirSync, rmSync, copyFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { resolvePaths, withMetaLock } from './library.js';
import { hashFile, randomId, sleepMs, validateRelativePath } from './fs-util.js';
import { claimTargetLock, publishRestoredTree } from './restore-publish.js';
import { SnapshotError } from './types.js';
import type { RestoreCorruptFile, RestoreReport, VersionRecord } from './types.js';

/** 从当前可见版本中按 `latest` / 序号 / ID 前缀选择版本。 */
export function resolveVersion(versions: VersionRecord[], selector: string): VersionRecord {
  const sel = selector.trim();
  if (sel === 'latest' || sel === '最新' || sel === 'newest') {
    const v = versions[versions.length - 1];
    if (!v) throw new SnapshotError('VERSION_NOT_FOUND', '库中还没有任何已提交版本。');
    return v;
  }
  const numMatch = /^v?(\d+)$/i.exec(sel);
  if (numMatch) {
    const seq = Number(numMatch[1]);
    const v = versions.find((x) => x.seq === seq);
    if (v) return v;
  }
  const byId = versions.find((v) => v.id === sel || v.id.startsWith(sel));
  if (byId) return byId;

  const list = versions.map((v) => `#${v.seq}（${v.message}）`).join('、');
  throw new SnapshotError(
    'VERSION_NOT_FOUND',
    `当前列表中找不到版本 "${selector}"。当前可见版本：${list || '（无）'}。` +
      `注意：已被历史容量淘汰的版本不能新发起恢复；若恢复早已开始，其租约会固定该版本直到读完。`,
  );
}

export interface RestoreOptions {
  /** 租约建立后、读取载荷前暂停的毫秒数（演示/测试用，模拟“恢复暂停”） */
  holdMs?: number;
  /** 若提供该屏障文件路径，暂停期间轮询到文件出现即提前继续 */
  holdBarrier?: string;
  /** 故障注入：发布前/发布后强杀进程（验证崩溃恢复与 GC 归属清理） */
  fault?: 'none' | 'crash-restore-before-publish' | 'crash-restore-after-publish';
}

/**
 * 恢复指定版本到一个“新目录”。
 *
 * 流程：
 * 1. 快速预检目标路径不存在（权威判定在第 5 步的不覆盖发布，杜绝与并发进程的竞态）。
 * 2. 在元数据锁内解析当前可见版本并写入 restore 租约（固定完整文件清单、哈希与
 *    目标/临时目录路径，供 GC 判定崩溃半成品归属）。此后即使该版本被其他进程淘汰，
 *    本恢复仍按租约里的清单读完。
 * 3. 在目标的同级临时目录中逐文件复制并校验哈希；收集全部损坏文件。
 * 4. 任一文件损坏：删除临时目录、发布 CORRUPT_CONTENT（含受影响路径），
 *    目标目录始终不会被创建/发布；其他版本不受影响。
 * 5. 持有跨库目标仲裁锁（同路径即使来自不同库也互斥），用一次“不覆盖”原子改名发布：
 *    争用同一路径最多一个成功；目标被任何进程抢先创建（即使为空）也原样保留并返回
 *    TARGET_EXISTS；胜方整棵目录树一次可见。
 * 6. 无论成败都撤销租约、释放仲裁锁并清理临时目录。
 */
export function runRestore(root: string, selector: string, targetDir: string, options: RestoreOptions = {}): RestoreReport {
  const p = resolvePaths(root);
  const targetAbs = resolve(targetDir);
  const fault = options.fault ?? 'none';

  // 快速预检（权威的不覆盖判定在 claim 锁内的发布步骤完成；两处语义一致：即使为空也保留）
  if (existsSync(targetAbs)) {
    throw new SnapshotError(
      'TARGET_EXISTS',
      `目标路径已存在且已被其他进程抢先创建（恢复发布采用不覆盖语义，即使为空目录也原样保留）: ${targetAbs}。` +
        '本次恢复未发布，请指定另一个不存在的新目录。',
      { target: targetAbs },
    );
  }
  mkdirSync(dirname(targetAbs), { recursive: true });

  // 1) 解析版本 + 建立固定租约（同一元数据事务内完成，避免“解析后被淘汰”的窗口）
  const leaseId = `lease-${randomId()}`;
  const tmpDir = `${dirname(targetAbs)}/.${basename(targetAbs)}.restore-${leaseId}-tmp`;
  const pinned = withMetaLock(root, (meta) => {
    const version = resolveVersion(meta.versions, selector);
    meta.leases.push({
      id: leaseId,
      kind: 'restore',
      pid: process.pid,
      createdAt: new Date().toISOString(),
      blobs: version.files.map((f) => f.hash),
      target: targetAbs,
      tmpDir,
      restore: {
        seq: version.seq,
        id: version.id,
        message: version.message,
        createdAt: version.createdAt,
        files: version.files.map((f) => ({ ...f })),
      },
    });
    return version;
  });

  const pin = pinned;
  let claim: ReturnType<typeof claimTargetLock> | null = null;

  try {
    // 2) 暂停点：租约已生效、版本已固定；此时其他进程可以保存/回收，
    //    GC 因租约而保留该版本的全部载荷。
    if (options.holdMs && options.holdMs > 0) {
      const deadline = Date.now() + options.holdMs;
      while (Date.now() < deadline) {
        if (options.holdBarrier && existsSync(options.holdBarrier)) break;
        sleepMs(50);
      }
    }

    mkdirSync(tmpDir, { recursive: true });
    const corrupt: RestoreCorruptFile[] = [];
    let totalBytes = 0;

    for (const f of pin.files) {
      validateRelativePath(f.path);
      const blobFile = `${p.blobsDir}/${f.hash.slice(0, 2)}/${f.hash}`;
      const dest = `${tmpDir}/${f.path}`;
      mkdirSync(dirname(dest), { recursive: true });

      if (!existsSync(blobFile)) {
        corrupt.push({ path: f.path, hash: f.hash, expectedSize: f.size, reason: 'missing' });
        rmSync(dest, { force: true });
        continue;
      }

      try {
        copyFileSync(blobFile, dest);
        const actual = hashFile(dest);
        if (actual.hash !== f.hash) {
          corrupt.push({
            path: f.path,
            hash: f.hash,
            expectedSize: f.size,
            actualHash: actual.hash,
            actualSize: actual.size,
            reason: 'hash-mismatch',
          });
          rmSync(dest, { force: true });
        } else if (actual.size !== f.size) {
          corrupt.push({
            path: f.path,
            hash: f.hash,
            expectedSize: f.size,
            actualHash: actual.hash,
            actualSize: actual.size,
            reason: 'size-mismatch',
          });
          rmSync(dest, { force: true });
        } else {
          totalBytes += f.size;
        }
      } catch (err) {
        corrupt.push({
          path: f.path,
          hash: f.hash,
          expectedSize: f.size,
          reason: 'hash-mismatch',
          ...(err as Error ? { actualHash: `read-error: ${(err as Error).message}` } : {}),
        });
        rmSync(dest, { force: true });
      }
    }

    // 3) 损坏：报告受影响路径，目标保持未发布
    if (corrupt.length > 0) {
      rmSync(tmpDir, { recursive: true, force: true });
      throw new SnapshotError(
        'CORRUPT_CONTENT',
        `恢复 #${pin.seq} 中止：${corrupt.length} 个文件内容损坏，目标目录保持未发布：${targetAbs}`,
        { target: targetAbs, corrupt },
      );
    }

    // 4) 故障注入：发布前被 kill -9（临时目录、仲裁锁、死租约均残留，等 GC 按归属清理）
    if (fault === 'crash-restore-before-publish') {
      claim = claimTargetLock(targetAbs);
      process.kill(process.pid, 'SIGKILL');
      throw new Error('fault injection did not terminate');
    }

    // 5) 跨库仲裁 + 原子不覆盖发布（同路径争用最多一个成功；抢先目标即使为空也保留）
    claim = claimTargetLock(targetAbs);
    publishRestoredTree(tmpDir, targetAbs);

    // 故障注入：发布成功后、清理前被 kill -9（已发布目标必须原样保留，GC 只清锁与租约）
    if (fault === 'crash-restore-after-publish') {
      process.kill(process.pid, 'SIGKILL');
      throw new Error('fault injection did not terminate');
    }

    return {
      ok: true,
      seq: pin.seq,
      id: pin.id,
      message: pin.message,
      target: targetAbs,
      fileCount: pin.files.length,
      bytes: totalBytes,
    };
  } finally {
    // 6) 清理临时目录（成功发布后 tmpDir 已被改名走，rm 为 no-op）、仲裁锁与租约
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* 尽力清理 */
    }
    try {
      claim?.release();
    } catch {
      /* 仲裁锁残留由后续 GC 的 PID 存活判定接管清理 */
    }
    try {
      withMetaLock(root, (meta) => {
        meta.leases = meta.leases.filter((l) => l.id !== leaseId);
      });
    } catch {
      /* 租约残留由后续 GC 的死租约回收逻辑处理 */
    }
  }
}
