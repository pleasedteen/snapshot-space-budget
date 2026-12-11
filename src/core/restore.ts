import { existsSync, mkdirSync, rmSync, renameSync, copyFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { resolvePaths, withMetaLock } from './library.js';
import { hashFile, randomId, sleepMs, validateRelativePath } from './fs-util.js';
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

/** 从灾备恢复库的归档清单中按序号 / ID 前缀选择一个已淘汰版本。 */
export function resolveArchivedVersion(archived: VersionRecord[], selector: string): VersionRecord {
  const sel = selector.trim();
  const numMatch = /^v?(\d+)$/i.exec(sel);
  if (numMatch) {
    const v = archived.find((x) => x.seq === Number(numMatch[1]));
    if (v) return v;
  }
  const byId = archived.find((v) => v.id === sel || v.id.startsWith(sel));
  if (byId) return byId;
  const list = archived.map((v) => `#${v.seq}（${v.message}）`).join('、');
  throw new SnapshotError(
    'VERSION_NOT_FOUND',
    `归档清单中找不到版本 "${selector}"。可恢复的已淘汰版本：${list || '（无）'}。`,
  );
}

export interface RestoreOptions {
  /** 租约建立后、读取载荷前暂停的毫秒数（演示/测试用，模拟“恢复暂停”） */
  holdMs?: number;
  /** 若提供该屏障文件路径，暂停期间轮询到文件出现即提前继续 */
  holdBarrier?: string;
  /** 从灾备恢复库的归档清单中恢复已淘汰版本（其载荷仍在 blobs/ 中） */
  archived?: boolean;
}

/**
 * 恢复指定版本到一个“新目录”。
 *
 * 流程：
 * 1. 在元数据锁内解析版本（可见版本，或 --archived 时的灾备归档版本）并写入 restore
 *    租约（固定完整文件清单与哈希）。此后即使该版本被其他进程淘汰，本恢复仍按租约读完。
 * 2. 在目标的同级临时目录中逐文件复制并校验哈希；收集全部损坏文件。
 * 3. 任一文件损坏：删除临时目录、发布 CORRUPT_CONTENT（含受影响路径），
 *    目标目录始终不会被创建/发布；其他版本不受影响。
 * 4. 全部完好后用一次 rename 把临时目录原子发布为目标目录。
 * 5. 无论成败都撤销租约并清理临时目录。
 */
export function runRestore(root: string, selector: string, targetDir: string, options: RestoreOptions = {}): RestoreReport {
  const p = resolvePaths(root);
  const targetAbs = resolve(targetDir);

  // 目标必须是尚不存在的新目录，保证“未发布”语义与原子 rename 不覆盖
  if (existsSync(targetAbs)) {
    throw new SnapshotError('TARGET_EXISTS', `目标目录已存在: ${targetAbs}。请指定一个不存在的新目录。`);
  }
  mkdirSync(dirname(targetAbs), { recursive: true });

  // 1) 解析版本 + 建立固定租约（同一元数据事务内完成，避免“解析后被淘汰”的窗口）
  const pinned = withMetaLock(root, (meta) => {
    const version = options.archived
      ? resolveArchivedVersion(meta.archived ?? [], selector)
      : resolveVersion(meta.versions, selector);
    const leaseId = `lease-${randomId()}`;
    meta.leases.push({
      id: leaseId,
      kind: 'restore',
      pid: process.pid,
      createdAt: new Date().toISOString(),
      blobs: version.files.map((f) => f.hash),
      restore: {
        seq: version.seq,
        id: version.id,
        message: version.message,
        createdAt: version.createdAt,
        files: version.files.map((f) => ({ ...f })),
      },
    });
    return { leaseId, version };
  });

  const leaseId = pinned.leaseId;
  const pin = pinned.version;
  const tmpDir = `${dirname(targetAbs)}/.${basename(targetAbs)}.restore-${leaseId}-tmp`;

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

    // 3) 损坏：目标保持未发布
    if (corrupt.length > 0) {
      rmSync(tmpDir, { recursive: true, force: true });
      throw new SnapshotError(
        'CORRUPT_CONTENT',
        `恢复 #${pin.seq} 中止：${corrupt.length} 个文件内容损坏，目标目录保持未发布：${targetAbs}`,
        { target: targetAbs, corrupt },
      );
    }

    // 4) 原子发布
    renameSync(tmpDir, targetAbs);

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
    // 5) 清理临时目录与租约（成功时 tmpDir 已被 rename 走，rm 为 no-op）
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* 尽力清理 */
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
