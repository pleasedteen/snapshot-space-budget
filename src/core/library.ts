import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  closeSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isPidAlive, randomId, sleepMs } from './fs-util.js';
import type { LibraryMeta } from './types.js';
import { SnapshotError } from './types.js';

/** 库在磁盘上的布局。 */
export interface LibraryPaths {
  root: string;
  metaFile: string;
  locksDir: string;
  metaLock: string;
  saveLock: string;
  blobsDir: string;
  packsDir: string;
  stagingDir: string;
  gcDir: string;
  journalFile: string;
}

export const META_FORMAT = 1;
const DEFAULT_HISTORY_CAPACITY = 100 * 1024 * 1024; // 100 MiB
const DEFAULT_INGEST_PEAK = 200 * 1024 * 1024; // 200 MiB
/** pack 布局下单个卷数据区的默认目标大小：1 MiB。 */
export const DEFAULT_PACK_TARGET_BYTES = 1024 * 1024;

export function resolvePaths(root: string): LibraryPaths {
  return {
    root,
    metaFile: join(root, 'library.json'),
    locksDir: join(root, 'locks'),
    metaLock: join(root, 'locks', 'meta.lock'),
    saveLock: join(root, 'locks', 'save.lock'),
    blobsDir: join(root, 'blobs'),
    packsDir: join(root, 'blobs', 'packs'),
    stagingDir: join(root, 'staging'),
    gcDir: join(root, 'gc'),
    journalFile: join(root, 'gc', 'compaction-journal.json'),
  };
}

/** 内容寻址载荷路径：blobs/ab/<完整sha256>，两级分片。 */
export function blobPath(p: LibraryPaths, hash: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new SnapshotError('BAD_ARGS', `非法载荷哈希: ${hash}`);
  return join(p.blobsDir, hash.slice(0, 2), hash);
}

export function isLibraryInitialized(root: string): boolean {
  return existsSync(join(root, 'library.json'));
}

/** 初始化（或幂等打开）一个库。已存在则校验并返回元数据。 */
export function initLibrary(
  root: string,
  config?: {
    historyCapacity?: number;
    ingestPeak?: number;
    storage?: 'flat' | 'pack';
    packTargetBytes?: number;
  },
): LibraryMeta {
  const p = resolvePaths(root);
  mkdirSync(p.root, { recursive: true });
  mkdirSync(p.locksDir, { recursive: true });
  mkdirSync(p.blobsDir, { recursive: true });
  mkdirSync(p.stagingDir, { recursive: true });

  if (existsSync(p.metaFile)) {
    const meta = loadMeta(root);
    if (config?.historyCapacity !== undefined) meta.config.historyCapacity = config.historyCapacity;
    if (config?.ingestPeak !== undefined) meta.config.ingestPeak = config.ingestPeak;
    if (config?.storage !== undefined) meta.config.storage = config.storage;
    if (config?.packTargetBytes !== undefined) meta.config.packTargetBytes = config.packTargetBytes;
    if (meta.config.storage === 'pack') mkdirSync(p.packsDir, { recursive: true });
    if (config !== undefined) writeMetaAtomic(root, meta);
    return meta;
  }

  const storage = config?.storage ?? 'flat';
  const meta: LibraryMeta = {
    format: META_FORMAT,
    createdAt: new Date().toISOString(),
    config: {
      historyCapacity: config?.historyCapacity ?? DEFAULT_HISTORY_CAPACITY,
      ingestPeak: config?.ingestPeak ?? DEFAULT_INGEST_PEAK,
      storage,
      packTargetBytes: config?.packTargetBytes ?? DEFAULT_PACK_TARGET_BYTES,
    },
    nextSeq: 1,
    versions: [],
    evictions: [],
    leases: [],
  };
  if (storage === 'pack') mkdirSync(p.packsDir, { recursive: true });
  writeMetaAtomic(root, meta);
  return meta;
}

/** 只读加载元数据；文件缺失给出明确错误。 */
export function loadMeta(root: string): LibraryMeta {
  const p = resolvePaths(root);
  if (!existsSync(p.metaFile)) {
    throw new SnapshotError(
      'NOT_INITIALIZED',
      `快照库尚未初始化: ${root}（请先运行 init）`,
    );
  }
  let raw: string;
  try {
    raw = readFileSync(p.metaFile, 'utf8');
  } catch (err) {
    throw new SnapshotError('NOT_INITIALIZED', `无法读取库元数据 ${p.metaFile}: ${(err as Error).message}`);
  }
  try {
    const meta = JSON.parse(raw) as LibraryMeta;
    if (meta.format !== META_FORMAT || !Array.isArray(meta.versions) || !meta.config) {
      throw new Error('元数据结构不被支持');
    }
    // 旧版（format=1）库没有物理布局字段：缺省即传统扁平哈希文件布局，
    // 保证“旧库可直接按原版本编号恢复”。
    if (meta.config.storage !== 'pack') meta.config.storage = 'flat';
    if (!Number.isInteger(meta.config.packTargetBytes) || meta.config.packTargetBytes <= 0) {
      meta.config.packTargetBytes = DEFAULT_PACK_TARGET_BYTES;
    }
    return meta;
  } catch (err) {
    throw new SnapshotError('NOT_INITIALIZED', `库元数据损坏 ${p.metaFile}: ${(err as Error).message}`);
  }
}

/**
 * 原子发布元数据：先写同目录临时文件再 rename。
 * rename 在同一文件系统内是原子操作，其他进程只会看到旧文件或新文件。
 */
export function writeMetaAtomic(root: string, meta: LibraryMeta): void {
  const p = resolvePaths(root);
  mkdirSync(p.root, { recursive: true });
  const tmp = join(p.root, `library.json.tmp-${process.pid}-${randomId()}`);
  writeFileSync(tmp, JSON.stringify(meta, null, 2), 'utf8');
  renameSync(tmp, p.metaFile);
}

// ---------------------------------------------------------------------------
// 跨进程 advisory 锁：O_EXCL 独占创建锁文件 + 持有者 PID 存活性判定。
// ---------------------------------------------------------------------------

interface LockFileContent {
  pid: number;
  token: string;
  at: number;
}

export interface LockHandle {
  path: string;
  token: string;
  release: () => void;
}

/**
 * 获取一把锁。
 * - 锁文件由 openSync('wx') 独占创建；
 * - 若锁存在但持有者进程已死（或锁文件无法解析且超过宽限时间），视为崩溃残留并接管；
 * - 否则在 timeoutMs 内重试。
 */
export function acquireLock(lockPath: string, options?: { timeoutMs?: number; label?: string }): LockHandle {
  const timeoutMs = options?.timeoutMs ?? 20_000;
  const label = options?.label ?? 'lock';
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  for (;;) {
    const token = randomId('lock-');
    let fd: number | undefined;
    try {
      fd = openSync(lockPath, 'wx');
      const content: LockFileContent = { pid: process.pid, token, at: Date.now() };
      // 一次写完整内容（小文件）
      const buf = Buffer.from(JSON.stringify(content), 'utf8');
      let off = 0;
      while (off < buf.length) {
        const n = writeSync(fd, buf, 0, buf.length, off);
        if (n <= 0) throw new Error('锁文件写入不完整');
        off += n;
      }
      closeSync(fd);
      fd = undefined;
      let released = false;
      return {
        path: lockPath,
        token,
        release: () => {
          if (released) return;
          released = true;
          try {
            const cur = JSON.parse(readFileSync(lockPath, 'utf8') as string) as LockFileContent;
            if (cur.token === token) unlinkSync(lockPath);
          } catch {
            // 锁文件已被崩溃恢复逻辑接管/删除，忽略
          }
        },
      };
    } catch (err) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;

      // 锁已存在：判断持有者是否还活着
      let holder: LockFileContent | null = null;
      let lockMtime = 0;
      try {
        holder = JSON.parse(readFileSync(lockPath, 'utf8')) as LockFileContent;
        lockMtime = statSync(lockPath).mtimeMs;
      } catch {
        // 空/半截锁文件（进程在创建后、写完成前被杀）
      }
      const staleUnreadable = holder === null && Date.now() - lockMtime > 2_000;
      const holderDead = holder !== null && !isPidAlive(holder.pid);
      if (holderDead || staleUnreadable) {
        try { unlinkSync(lockPath); } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
        continue; // 立即重试创建
      }
      if (Date.now() >= deadline) {
        const who = holder ? `pid=${holder.pid}` : '未知持有者';
        throw new SnapshotError(
          'LOCK_TIMEOUT',
          `获取${label}超时（${timeoutMs}ms）：${lockPath} 被 ${who} 持有。若确认是崩溃残留，可删除该锁文件后重试。`,
        );
      }
      sleepMs(Math.min(40 + attempt * 25, 200));
      attempt++;
    }
  }
}

// ---------------------------------------------------------------------------

/**
 * 在元数据锁内执行“读-改-原子写”。fn 直接修改传入的 meta；
 * 只有 fn 正常返回后才发布新元数据，抛错则不发布（保持旧状态）。
 */
export function withMetaLock<T>(root: string, fn: (meta: LibraryMeta) => T): T {
  const p = resolvePaths(root);
  const lock = acquireLock(p.metaLock, { timeoutMs: 15_000, label: '元数据锁' });
  try {
    const meta = loadMeta(root);
    const result = fn(meta);
    writeMetaAtomic(root, meta);
    return result;
  } finally {
    lock.release();
  }
}

/** 清理根目录下残留的元数据临时文件（崩溃留下，属元数据，不计容量）。 */
export function cleanMetaTempFiles(root: string): number {
  let removed = 0;
  for (const name of readdirSync(root)) {
    if (name.startsWith('library.json.tmp-')) {
      try { unlinkSync(join(root, name)); removed++; } catch { /* ignore */ }
    }
  }
  return removed;
}
