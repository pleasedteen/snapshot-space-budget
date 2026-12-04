import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePaths, loadMeta } from './library.js';
import { hashFile } from './fs-util.js';
import { verifyBlob } from './integrity.js';
import type { CheckReport } from './types.js';

/**
 * 全库完整性校验：
 * - 对 blobs/ 下每个载荷重算 sha256，核对文件名（能发现静默损坏/位翻转）；
 * - 对所有可见版本引用的每个条目做存在性 + 哈希 + 大小校验。
 * （已淘汰版本的载荷若仍在盘上，也会被第一项覆盖。）
 */
export function runCheck(root: string): CheckReport {
  const p = resolvePaths(root);
  const meta = loadMeta(root);
  const corrupt: CheckReport['corrupt'] = [];
  let blobFilesChecked = 0;
  let referencedFilesChecked = 0;

  // 1) 磁盘上的全部载荷
  const blobsDir = p.blobsDir;
  let shards: import('node:fs').Dirent[] = [];
  try {
    shards = readdirSync(blobsDir, { withFileTypes: true });
  } catch {
    /* 无 blobs 目录 */
  }
  for (const shard of shards) {
    if (!shard.isDirectory() || !/^[0-9a-f]{2}$/.test(shard.name)) continue;
    const shardDir = join(blobsDir, shard.name);
    for (const ent of readdirSync(shardDir, { withFileTypes: true })) {
      if (!ent.isFile() || !/^[0-9a-f]{64}$/.test(ent.name)) continue;
      const full = join(shardDir, ent.name);
      blobFilesChecked++;
      const { hash, size } = hashFile(full);
      if (hash !== ent.name) {
        corrupt.push({
          kind: 'blob',
          location: full,
          hash: ent.name,
          detail: `载荷内容哈希 ${hash} 与文件名 ${ent.name} 不一致（${size} B）`,
        });
      }
    }
  }

  // 2) 可见版本引用
  for (const version of meta.versions) {
    for (const f of version.files) {
      referencedFilesChecked++;
      const result = verifyBlob(root, f.hash, f.size);
      if (!result.ok) {
        corrupt.push({
          kind: 'reference',
          location: `#${version.seq} ${f.path}`,
          hash: f.hash,
          detail:
            result.reason === 'missing'
              ? '引用的载荷缺失'
              : `${result.reason}：期望 ${f.hash} / ${f.size} B，实际 ${result.actualHash ?? '?'} / ${result.actualSize ?? '?'} B`,
        });
      }
    }
  }

  return { ok: corrupt.length === 0, blobFilesChecked, referencedFilesChecked, corrupt };
}
