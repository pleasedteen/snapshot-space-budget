import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePaths, loadMeta } from './library.js';
import { hashFile } from './fs-util.js';
import { buildLocationIndex, scanPackFiles, verifyPackIndex } from './pack-store.js';
import type { CheckReport } from './types.js';

/**
 * 全库完整性校验：
 * - 对 blobs/ 下每个扁平载荷重算 sha256，核对文件名（能发现静默损坏/位翻转）；
 * - 对 blobs/packs 下每个卷重算全部条目的区间哈希与大小；
 * - 对所有可见版本引用的每个条目做存在性 + 哈希 + 大小校验（flat/pack 统一位置索引）。
 * （已淘汰版本的载荷若仍在盘上，也会被前两项覆盖。）
 */
export function runCheck(root: string): CheckReport {
  const p = resolvePaths(root);
  const meta = loadMeta(root);
  const corrupt: CheckReport['corrupt'] = [];
  let blobFilesChecked = 0;
  let referencedFilesChecked = 0;
  let packFilesChecked = 0;
  let packEntriesChecked = 0;

  // 1a) 扁平载荷：blobs/ab/<hash>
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

  // 1b) pack 卷：逐卷解析索引并巡检每个区间（每卷只哈希一遍，问题按卷路径归档）
  const packScan = scanPackFiles(blobsDir);
  const problemsByPack = new Map<string, Array<{ hash: string; reason: string; detail: string }>>();
  for (const pk of packScan.packs) {
    packFilesChecked++;
    if (!pk.index) {
      corrupt.push({ kind: 'pack', location: pk.path, detail: `卷索引无法解析: ${pk.indexError ?? 'unknown'}` });
      continue;
    }
    packEntriesChecked += pk.index.entries.length;
    const problems = verifyPackIndex(pk.index);
    if (problems.length > 0) problemsByPack.set(pk.path, problems);
    for (const problem of problems) {
      corrupt.push({
        kind: 'pack',
        location: `${pk.name}#${problem.hash.slice(0, 12)}`,
        hash: problem.hash,
        detail: `卷内条目 ${problem.reason}: ${problem.detail}`,
      });
    }
  }

  // 2) 可见版本引用（统一走 flat/pack 位置索引；物理内容已在上面的全量巡检中核对）
  const locations = buildLocationIndex(blobsDir);
  for (const version of meta.versions) {
    for (const f of version.files) {
      referencedFilesChecked++;
      const loc = locations.get(f.hash);
      if (!loc) {
        corrupt.push({
          kind: 'reference',
          location: `#${version.seq} ${f.path}`,
          hash: f.hash,
          detail: '引用的载荷缺失（扁平文件与 pack 卷索引中均不存在）',
        });
        continue;
      }
      if (loc.size !== f.size) {
        corrupt.push({
          kind: 'reference',
          location: `#${version.seq} ${f.path}`,
          hash: f.hash,
          detail: `大小不一致：期望 ${f.size} B，位置记录 ${loc.size} B`,
        });
        continue;
      }
      if (loc.kind === 'pack') {
        // 复用 1b 的整卷巡检结果，避免对同一卷按引用重复哈希
        const problem = problemsByPack.get(loc.pack.path)?.find((x) => x.hash === f.hash);
        if (problem) {
          corrupt.push({
            kind: 'reference',
            location: `#${version.seq} ${f.path}`,
            hash: f.hash,
            detail: `卷内引用校验失败：${problem.reason} ${problem.detail}`,
          });
        }
      } else {
        const h = hashFile(loc.path);
        if (h.hash !== f.hash || h.size !== f.size) {
          corrupt.push({
            kind: 'reference',
            location: `#${version.seq} ${f.path}`,
            hash: f.hash,
            detail: `扁平引用校验失败：期望 ${f.hash}/${f.size}，实际 ${h.hash}/${h.size}`,
          });
        }
      }
    }
  }

  return {
    ok: corrupt.length === 0,
    blobFilesChecked,
    referencedFilesChecked,
    packFilesChecked,
    packEntriesChecked,
    corrupt,
  };
}
