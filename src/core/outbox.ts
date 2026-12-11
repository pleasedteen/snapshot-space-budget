import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePaths } from './library.js';
import { randomId } from './fs-util.js';
import { BACKUP_FORMAT } from './library.js';
import type {
  EvictionRecord,
  LibraryConfig,
  LibraryMeta,
  OutboxEntry,
  VersionRecord,
} from './types.js';

/**
 * 待发箱（outbox）：主库内“已提交保存 → 离线备份盘”之间的持久接力点。
 *
 * 关键不变量：
 * - 待发记录在版本元数据提交**之前**原子落盘（临时文件 + rename）。
 *   因此只要某版本在 library.json 中可见（或出现在淘汰审计里），
 *   outbox 里必然存在它的记录，直到该记录被 backup sync 确认送走后删除。
 * - GC 把全部待发记录引用的哈希视为根：尚未送到备份盘的载荷不会被回收，
 *   备份盘离线多久都不影响主库正常保存与回收。
 * - 待发文件命名 `<seq>.json`，序号单调，sync 按序号顺序投递（只在盘尾追加）。
 */

export function outboxEntryPath(root: string, seq: number): string {
  return join(resolvePaths(root).outboxDir, `${seq}.json`);
}

/**
 * 在元数据提交前写一条待发记录（原子 rename 发布）。
 * 传入的是提交事务内计算好的新版本、提交后可见列表与本次淘汰版本。
 */
export function writeOutboxEntry(
  root: string,
  input: {
    libraryId: string;
    seq: number;
    version: VersionRecord;
    visibleAfter: VersionRecord[];
    evicted: VersionRecord[];
    evictions: EvictionRecord[];
    nextSeqAfter: number;
    config: LibraryConfig;
    createdAt: string;
  },
): OutboxEntry {
  const p = resolvePaths(root);
  mkdirSync(p.outboxDir, { recursive: true });
  const entry: OutboxEntry = {
    format: BACKUP_FORMAT,
    libraryId: input.libraryId,
    kind: 'save',
    seq: input.seq,
    version: input.version,
    visibleAfter: input.visibleAfter,
    evicted: input.evicted,
    evictions: input.evictions,
    nextSeqAfter: input.nextSeqAfter,
    config: input.config,
    createdAt: input.createdAt,
  };
  const final = outboxEntryPath(root, input.seq);
  const tmp = join(p.outboxDir, `.${input.seq}.json.tmp-${process.pid}-${randomId()}`);
  writeFileSync(tmp, JSON.stringify(entry), 'utf8');
  renameSync(tmp, final);
  return entry;
}

/** 读取并解析一条待发记录；损坏文件抛出由调用方决定策略。 */
export function readOutboxEntry(root: string, seq: number): OutboxEntry {
  return JSON.parse(readFileSync(outboxEntryPath(root, seq), 'utf8')) as OutboxEntry;
}

/** 列出全部待发记录，按序号升序（盘离线期间可积压多条）。 */
export function listOutbox(root: string): OutboxEntry[] {
  const dir = resolvePaths(root).outboxDir;
  if (!existsSync(dir)) return [];
  const seqs: number[] = [];
  for (const name of readdirSync(dir)) {
    const m = /^(\d+)\.json$/.exec(name);
    if (m) seqs.push(Number(m[1]));
  }
  return seqs.sort((a, b) => a - b).map((seq) => readOutboxEntry(root, seq));
}

/** 待发记录固定的全部载荷哈希（GC 根集合的一部分）。 */
export function outboxBlobSet(root: string): Set<string> {
  const set = new Set<string>();
  for (const entry of listOutbox(root)) {
    for (const v of entry.visibleAfter) for (const f of v.files) set.add(f.hash);
    for (const v of entry.evicted) for (const f of v.files) set.add(f.hash);
  }
  return set;
}

/** sync 确认一帧已完整追加到备份盘后，删除对应待发记录。 */
export function removeOutboxEntry(root: string, seq: number): void {
  try {
    unlinkSync(outboxEntryPath(root, seq));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/**
 * 对账：删除“库中已不存在对应提交”的孤儿待发记录。
 * 正常流程下 outbox 先于元数据写，不会产生孤儿；
 * 仅当进程在写好待发记录后、元数据原子发布前崩溃才可能出现。
 * 这类记录对应的版本从未生效，直接丢弃即可（绝不能送到备份盘）。
 * 返回被清理的条数。
 */
export function reconcileOutbox(root: string, meta: LibraryMeta): number {
  const known = new Set<number>(meta.versions.map((v) => v.seq));
  for (const e of meta.evictions) known.add(e.seq);
  let removed = 0;
  for (const entry of listOutbox(root)) {
    if (!known.has(entry.seq)) {
      removeOutboxEntry(root, entry.seq);
      removed++;
    }
  }
  // 清理崩溃留下的临时文件
  const dir = resolvePaths(root).outboxDir;
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (name.includes('.tmp-')) {
        try { rmSync(join(dir, name), { force: true }); removed++; } catch { /* ignore */ }
      }
    }
  }
  return removed;
}
