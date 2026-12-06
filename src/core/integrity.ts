import { buildLocationIndex, verifyLocation } from './pack-store.js';
import { resolvePaths } from './library.js';

export type BlobIntegrity =
  | { ok: true; size: number; hash: string }
  | { ok: false; reason: 'missing' | 'hash-mismatch' | 'size-mismatch'; expectedHash: string; expectedSize: number; actualHash?: string; actualSize?: number };

/**
 * 校验一份内容寻址载荷的完整性：存在、字节数与期望一致、
 * 内容 sha256 与期望哈希一致。物理位置可以是传统扁平文件或 pack 卷区间。
 * 保存复用前、恢复读取前、check 命令都使用它（沿用同一套复用前校验规则）。
 */
export function verifyBlob(root: string, hash: string, expectedSize: number): BlobIntegrity {
  const blobsDir = resolvePaths(root).blobsDir;
  const index = buildLocationIndex(blobsDir);
  const loc = index.get(hash);
  if (!loc) {
    return { ok: false, reason: 'missing', expectedHash: hash, expectedSize };
  }
  const result = verifyLocation(loc, hash, expectedSize);
  if (result.ok) return { ok: true, size: expectedSize, hash };
  return {
    ok: false,
    reason: result.reason,
    expectedHash: hash,
    expectedSize,
    actualHash: result.actualHash,
    actualSize: result.actualSize,
  };
}
