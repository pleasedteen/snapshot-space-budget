import { existsSync, statSync } from 'node:fs';
import { hashFile } from './fs-util.js';
import { blobFilePath } from './capacity.js';

export type BlobIntegrity =
  | { ok: true; size: number; hash: string }
  | { ok: false; reason: 'missing' | 'hash-mismatch' | 'size-mismatch'; expectedHash: string; expectedSize: number; actualHash?: string; actualSize?: number };

/**
 * 校验一份内容寻址载荷的完整性：文件存在、字节数与期望一致、
 * 内容 sha256 与文件名（期望哈希）一致。
 * 保存复用已有载荷前、恢复读取前、check 命令都使用它。
 */
export function verifyBlob(root: string, hash: string, expectedSize: number): BlobIntegrity {
  const file = blobFilePath(root, hash);
  if (!existsSync(file)) {
    return { ok: false, reason: 'missing', expectedHash: hash, expectedSize };
  }
  let actualSize: number;
  try {
    actualSize = statSync(file).size;
  } catch {
    return { ok: false, reason: 'missing', expectedHash: hash, expectedSize };
  }
  if (actualSize !== expectedSize) {
    // 大小都不对时不必再算哈希；仍算出实际哈希有助于报告
    let actualHash: string | undefined;
    try {
      actualHash = hashFile(file).hash;
    } catch {
      /* ignore */
    }
    return { ok: false, reason: 'size-mismatch', expectedHash: hash, expectedSize, actualHash, actualSize };
  }
  const { hash: actualHash, size } = hashFile(file);
  if (actualHash !== hash) {
    return { ok: false, reason: 'hash-mismatch', expectedHash: hash, expectedSize, actualHash, actualSize };
  }
  return { ok: true, size, hash: actualHash };
}
