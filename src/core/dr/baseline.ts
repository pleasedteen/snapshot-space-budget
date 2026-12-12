/**
 * 只读基线：灾备恢复的第一块、也是最大的一块材料。
 *
 * 创建基线时把工作库在该提交点的完整元数据（版本/淘汰审计/配置/提交日志，
 * 去掉运行时租约）与 blobs/ 下全部载荷原样复制到灾备区 baseline/，
 * 随后把基线目录树置为只读（文件 0444、目录 0555），工具本身也拒绝改写。
 *
 * 基线一旦创建不可重建覆盖（一个灾备区只保留一份基线）；后续每次保存
 * 只追加小批次，共用的大素材（如 4 MiB）只随基线传送一次。
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { loadMeta } from '../library.js';
import { scanContent, blobFilePath } from '../capacity.js';
import { copyAndHash, hashFile, nowIso, randomId } from '../fs-util.js';
import { SnapshotError } from '../types.js';
import type { DrBaselineManifest, DrLink, DrStoreDescriptor, LibraryMeta } from '../types.js';
import {
  DR_BASELINE_FORMAT,
  DR_STORE_FORMAT,
  drLinkFile,
  drPaths,
  writeJsonAtomic,
} from './format.js';

export interface CreateBaselineReport {
  ok: true;
  store: string;
  baselineDir: string;
  baselineId: string;
  storeId: string;
  baselineSeq: number;
  blobCount: number;
  blobBytes: number;
  readOnly: boolean;
  linked: string;
  createdAt: string;
}

/** 在 <root> 工作库与 <store> 灾备区之间建立只读基线与关联。 */
export function createBaseline(root: string, store: string): CreateBaselineReport {
  const rootAbs = resolve(root);
  const storeAbs = resolve(store);
  const meta = loadMeta(rootAbs); // 未初始化抛 NOT_INITIALIZED
  const p = drPaths(storeAbs);

  if (existsSync(p.baselineManifest)) {
    throw new SnapshotError(
      'DR_BASELINE_EXISTS',
      `灾备区已存在只读基线: ${p.baselineManifest}。一个灾备区只保留一份基线；请使用新的灾备目录，` +
        `或用 dr status 查看已有基线与批次。`,
    );
  }

  // 目录骨架（baseline 只读化之前先建好可写结构）
  mkdirSync(p.baselineDir, { recursive: true });
  mkdirSync(p.baselineBlobsDir, { recursive: true });
  mkdirSync(p.batchesDir, { recursive: true });
  mkdirSync(p.stateDir, { recursive: true });

  const baselineId = `base-${randomId()}`;
  const storeId = `dr-${randomId()}`;
  const baselineSeq = meta.nextSeq - 1;
  if (baselineSeq < 0) {
    throw new SnapshotError('DR_NOT_READY', '工作库尚无任何已提交版本，不能建立基线（请先至少保存一次）。');
  }

  // 1) 复制全部现有载荷（边复制边哈希，文件名即期望哈希，任何不一致立即失败）
  const scan = scanContent(rootAbs);
  const blobIndex: Array<{ hash: string; size: number }> = [];
  let blobBytes = 0;
  for (const b of scan.blobs) {
    const dest = join(p.baselineBlobsDir, b.hash.slice(0, 2), b.hash);
    const copied = copyAndHash(b.path, dest);
    if (copied.hash !== b.hash || copied.size !== b.size) {
      throw new SnapshotError(
        'DR_IO',
        `基线复制载荷失败：${b.hash} 源 ${b.size}B 哈希 ${copied.hash}，与内容寻址名不一致。`,
      );
    }
    blobIndex.push({ hash: b.hash, size: b.size });
    blobBytes += b.size;
  }
  blobIndex.sort((a, b) => a.hash.localeCompare(b.hash));

  // 2) 基线元数据快照：剥离运行时租约（租约是跨进程协调状态，不属于灾备材料）
  const snapshot: LibraryMeta = { ...meta, leases: [] };
  const manifest: DrBaselineManifest = {
    format: DR_BASELINE_FORMAT,
    version: 1,
    baselineId,
    createdAt: nowIso(),
    sourceRoot: rootAbs,
    baselineSeq,
    config: { ...meta.config },
    meta: snapshot,
    blobs: blobIndex,
    blobCount: blobIndex.length,
    blobBytes,
    readOnly: true,
  };

  const descriptor: DrStoreDescriptor = {
    format: DR_STORE_FORMAT,
    version: 1,
    storeId,
    createdAt: manifest.createdAt,
    baselineId,
    baselineSeq,
    sourceRoot: rootAbs,
  };

  // 3) 原子发布清单与描述符
  writeJsonAtomic(p.baselineManifest, manifest);
  writeJsonAtomic(p.descriptor, descriptor);

  // 4) 工作库侧关联：保存提交后据此自动追加批次
  const link: DrLink = {
    format: 'snapshot-dr-link',
    version: 1,
    store: storeAbs,
    storeId,
    baselineId,
    baselineSeq,
    linkedAt: nowIso(),
  };
  writeJsonAtomic(drLinkFile(rootAbs), link);

  // 5) 只读化基线树（文件 0444 / 目录 0555）。非 root 下由内核强制；
  //    工具层也不会向 baseline 写任何内容。
  makeTreeReadOnly(p.baselineDir);

  return {
    ok: true,
    store: storeAbs,
    baselineDir: p.baselineDir,
    baselineId,
    storeId,
    baselineSeq,
    blobCount: blobIndex.length,
    blobBytes,
    readOnly: true,
    linked: drLinkFile(rootAbs),
    createdAt: manifest.createdAt,
  };
}

/** 读取并校验灾备区描述符 + 基线清单。 */
export function loadBaseline(store: string): {
  storeAbs: string;
  paths: ReturnType<typeof drPaths>;
  descriptor: DrStoreDescriptor;
  manifest: DrBaselineManifest;
} {
  const storeAbs = resolve(store);
  const p = drPaths(storeAbs);
  if (!existsSync(p.descriptor) || !existsSync(p.baselineManifest)) {
    throw new SnapshotError(
      'DR_NOT_READY',
      `灾备区尚未建立只读基线: ${storeAbs}（请先运行 dr baseline --root <工作库> --dr <灾备目录>）`,
    );
  }
  let descriptor: DrStoreDescriptor;
  let manifest: DrBaselineManifest;
  try {
    descriptor = JSON.parse(readFileSync(p.descriptor, 'utf8')) as DrStoreDescriptor;
    manifest = JSON.parse(readFileSync(p.baselineManifest, 'utf8')) as DrBaselineManifest;
  } catch (err) {
    throw new SnapshotError('DR_NOT_READY', `灾备元数据损坏: ${(err as Error).message}`);
  }
  if (descriptor.format !== DR_STORE_FORMAT || manifest.format !== DR_BASELINE_FORMAT) {
    throw new SnapshotError('DR_NOT_READY', '灾备区格式不受支持');
  }
  return { storeAbs, paths: p, descriptor, manifest };
}

/** 读取工作库的 DR 关联；未关联或损坏返回 null。 */
export function readDrLink(root: string): DrLink | null {
  const file = drLinkFile(resolve(root));
  if (!existsSync(file)) return null;
  try {
    const link = JSON.parse(readFileSync(file, 'utf8')) as DrLink;
    if (link.format !== 'snapshot-dr-link' || typeof link.store !== 'string') return null;
    return link;
  } catch {
    return null;
  }
}

/** 校验基线全部载荷的哈希/大小与清单一致（dr verify 使用）。 */
export function verifyBaseline(store: string): {
  ok: boolean;
  checked: number;
  corrupt: Array<{ hash: string; reason: string }>;
} {
  const { manifest, paths } = loadBaseline(store);
  const corrupt: Array<{ hash: string; reason: string }> = [];
  let checked = 0;
  for (const b of manifest.blobs) {
    checked++;
    const file = join(paths.baselineBlobsDir, b.hash.slice(0, 2), b.hash);
    if (!existsSync(file)) {
      corrupt.push({ hash: b.hash, reason: 'missing' });
      continue;
    }
    let actual: { hash: string; size: number };
    try {
      actual = hashFile(file);
    } catch (err) {
      corrupt.push({ hash: b.hash, reason: `read-error: ${(err as Error).message}` });
      continue;
    }
    if (actual.hash !== b.hash || actual.size !== b.size) {
      corrupt.push({
        hash: b.hash,
        reason: `hash/size mismatch: got ${actual.hash.slice(0, 12)}/${actual.size} expected ${b.hash.slice(0, 12)}/${b.size}`,
      });
    }
  }
  return { ok: corrupt.length === 0, checked, corrupt };
}

/** 按哈希取工作库载荷路径。 */
export function workBlobPath(root: string, hash: string): string {
  return blobFilePath(root, hash);
}

/** 递归把目录树置为只读：先文件 0444，再目录 0555（自底向上）。 */
function makeTreeReadOnly(dir: string): void {
  const dirs: string[] = [];
  const walk = (cur: string): void => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full);
        dirs.push(full);
      } else if (ent.isFile()) {
        try { chmodSync(full, 0o444); } catch { /* 某些文件系统不支持 chmod */ }
      }
    }
  };
  walk(dir);
  for (const d of dirs) {
    try { chmodSync(d, 0o555); } catch { /* ignore */ }
  }
  try { chmodSync(dir, 0o555); } catch { /* ignore */ }
}

/** 供测试/工具判断文件存在。 */
export function fileExists(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}
