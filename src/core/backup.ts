import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
  writeSync,
  fsyncSync,
  ftruncateSync,
  copyFileSync,
  unlinkSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import {
  BACKUP_FORMAT,
  blobPath,
  loadMeta,
  resolvePaths,
  requireLibraryId,
  withMetaLock,
} from './library.js';
import { nowIso, randomId, validateRelativePath } from './fs-util.js';
import {
  listOutbox,
  reconcileOutbox,
  removeOutboxEntry,
} from './outbox.js';
import { SnapshotError } from './types.js';
import type {
  BackupBaselinePayload,
  BackupInitReport,
  BackupPoint,
  BackupRecoverReport,
  BackupSavePayload,
  BackupStatusReport,
  BackupSyncReport,
  LibraryMeta,
  OutboxEntry,
  VersionRecord,
} from './types.js';

// ---------------------------------------------------------------------------
// 备份盘布局与帧式只追加日志
// ---------------------------------------------------------------------------

/**
 * 备份盘（可随时离线的外部盘）布局：
 *
 * <backupRoot>/
 *   backup.json        # 盘身份：libraryId、创建时间（基线时写一次，之后不再改写）
 *   blobs/ab/<sha256>  # 内容寻址载荷，与主库同构；只增不删
 *   journal.log        # 只追加帧日志：1 个基线帧 + 若干完整保存帧
 *   tmp/               # 接收过程中的临时目录
 *
 * journal.log 的每一帧自带长度与尾部提交标记：
 *
 *   MAGIC(4B = SNAP) | totalLen(4B LE) | payload JSON(UTF-8) | sha256hex(64B) | COMMIT(4B = DONE)
 *
 * 接收进程在任何时刻被 kill -9 / 拔盘，盘尾只会留下一帧没写完的“半次保存”：
 * 缺 COMMIT、长度不足或校验和不符。回放时把它及之后的内容整体截断，
 * 默认恢复到上一次完整保存。完整帧一旦带上 COMMIT 即不可变，后续只能在盘尾追加。
 */

const MAGIC = Buffer.from('SNAP', 'ascii');
const COMMIT = Buffer.from('DONE', 'ascii');
const HEADER_LEN = 8; // MAGIC(4) + totalLen(4)
const TRAILER_LEN = 68; // sha256 hex(64) + COMMIT(4)
const JOURNAL_NAME = 'journal.log';
const BACKUP_META_NAME = 'backup.json';

export interface BackupPaths {
  root: string;
  metaFile: string;
  journal: string;
  blobsDir: string;
  tmpDir: string;
}

export function backupPaths(backupRoot: string): BackupPaths {
  const root = resolve(backupRoot);
  return {
    root,
    metaFile: join(root, BACKUP_META_NAME),
    journal: join(root, JOURNAL_NAME),
    blobsDir: join(root, 'blobs'),
    tmpDir: join(root, 'tmp'),
  };
}

interface BackupIdentity {
  format: number;
  libraryId: string;
  createdAt: string;
}

function readBackupIdentity(bp: BackupPaths): BackupIdentity {
  if (!existsSync(bp.metaFile)) {
    throw new SnapshotError('BACKUP_CORRUPT', `备份盘缺少 ${BACKUP_META_NAME}: ${bp.root}`);
  }
  try {
    const id = JSON.parse(readFileSync(bp.metaFile, 'utf8')) as BackupIdentity;
    if (!id.libraryId) throw new Error('缺少 libraryId');
    return id;
  } catch (err) {
    throw new SnapshotError('BACKUP_CORRUPT', `备份盘身份文件损坏: ${(err as Error).message}`);
  }
}

/** 备份盘目录是否在线（存在且可读）。 */
export function isBackupOnline(backupRoot: string): boolean {
  try {
    return existsSync(backupRoot) && statSync(backupRoot).isDirectory();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 帧编码 / 解码
// ---------------------------------------------------------------------------

interface EncodedFrame {
  bytes: Buffer;
  payloadLength: number;
}

function encodeFrame(payload: unknown): EncodedFrame {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const totalLen = HEADER_LEN + json.length + TRAILER_LEN;
  const buf = Buffer.allocUnsafe(totalLen);
  let off = 0;
  MAGIC.copy(buf, off); off += 4;
  buf.writeUInt32LE(totalLen, off); off += 4;
  json.copy(buf, off); off += json.length;
  const digest = createHash('sha256').update(json).digest('hex');
  buf.write(digest, off, 'ascii'); off += 64;
  COMMIT.copy(buf, off);
  return { bytes: buf, payloadLength: json.length };
}

type ParsedFrame =
  | { ok: true; payload: unknown; frameLen: number }
  | { ok: false; frameLen: number; reason: string };

/** 在给定偏移处尝试解析一帧；失败时给出该坏帧占用的字节数（用于截断/再同步）。 */
function parseFrameAt(buf: Buffer, offset: number, fileLen: number): ParsedFrame {
  // 连头部都不完整：残尾全部属于半次保存
  if (fileLen - offset < HEADER_LEN) {
    return { ok: false, frameLen: fileLen - offset, reason: '帧头不完整（接收中断）' };
  }
  if (!buf.subarray(offset, offset + 4).equals(MAGIC)) {
    return { ok: false, frameLen: fileLen - offset, reason: '帧魔数错误' };
  }
  const totalLen = buf.readUInt32LE(offset + 4);
  if (totalLen < HEADER_LEN + TRAILER_LEN || offset + totalLen > fileLen) {
    // 声明长度超过盘尾：写到一半被中断，残尾即半次保存
    return { ok: false, frameLen: fileLen - offset, reason: '帧体不完整（接收中断）' };
  }
  const jsonStart = offset + HEADER_LEN;
  const jsonEnd = offset + totalLen - TRAILER_LEN;
  const digestStart = jsonEnd;
  const commitStart = digestStart + 64;
  if (!buf.subarray(commitStart, commitStart + 4).equals(COMMIT)) {
    return { ok: false, frameLen: totalLen, reason: '缺少提交标记 DONE（半次保存）' };
  }
  const json = buf.subarray(jsonStart, jsonEnd);
  const expectedDigest = createHash('sha256').update(json).digest('hex');
  const actualDigest = buf.subarray(digestStart, digestStart + 64).toString('ascii');
  if (actualDigest !== expectedDigest) {
    return { ok: false, frameLen: totalLen, reason: '帧校验和不符' };
  }
  try {
    return { ok: true, payload: JSON.parse(json.toString('utf8')), frameLen: totalLen };
  } catch (err) {
    return { ok: false, frameLen: totalLen, reason: `帧载荷不是合法 JSON: ${(err as Error).message}` };
  }
}

/** 从 offset 起寻找下一个帧魔数位置；找不到返回 -1。 */
function findNextMagic(buf: Buffer, offset: number): number {
  return buf.indexOf(MAGIC, offset);
}

export interface JournalRead {
  /** 全部完整帧的载荷（按追加顺序） */
  frames: unknown[];
  /** 检测到的半次/损坏帧数量（含盘尾与已被后续完整帧越过的残帧） */
  tornFrames: number;
  /** 最后一个完整帧结束之后的字节偏移（盘尾若有残帧则 < fileLength） */
  validLength: number;
  /** 当前日志文件总字节 */
  fileLength: number;
}

/**
 * 只读回放整份日志，不修改磁盘。
 * 接收中断可能在盘尾留下半帧；若中断后又追加过完整帧（上一轮 sync 已截断残帧的
 * 场景之外的极端情况），解析器靠帧魔数再同步，跳过残帧、继续读出后续完整帧。
 * 只有“一直连续到 EOF 的残尾”才会使 validLength < fileLength，供截断使用。
 */
export function readJournal(bp: BackupPaths): JournalRead {
  if (!existsSync(bp.journal)) return { frames: [], tornFrames: 0, validLength: 0, fileLength: 0 };
  const buf = readFileSync(bp.journal);
  const frames: unknown[] = [];
  let torn = 0;
  let offset = 0;
  let lastCompleteEnd = 0;
  while (offset < buf.length) {
    const parsed = parseFrameAt(buf, offset, buf.length);
    if (parsed.ok) {
      frames.push(parsed.payload);
      offset += parsed.frameLen;
      lastCompleteEnd = offset;
      continue;
    }
    torn++;
    // 残帧：寻找下一个魔数再同步；若 EOF 前没有下一个魔数，说明残帧连续到盘尾
    const next = findNextMagic(buf, offset + 1);
    if (next < 0) {
      offset = buf.length; // 残尾到 EOF
      break;
    }
    offset = next;
  }
  return {
    frames,
    tornFrames: torn,
    validLength: lastCompleteEnd,
    fileLength: buf.length,
  };
}

/**
 * 截断盘尾连续的半次/损坏帧，使日志回到“最后一次完整保存”之后。
 * 只截尾部、不动任何完整帧；无盘尾残帧时不写盘。
 */
function truncateTornFrames(bp: BackupPaths, read: JournalRead): number {
  if (read.validLength >= read.fileLength) return 0;
  const fd = openSync(bp.journal, 'r+');
  try {
    ftruncateSync(fd, read.validLength);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return read.tornFrames;
}

/** 把一帧原子地追加到日志盘尾：完整缓冲一次写入并 fsync，COMMIT 与数据同帧落盘。 */
function appendFrame(bp: BackupPaths, payload: unknown): number {
  const { bytes } = encodeFrame(payload);
  mkdirSync(dirname(bp.journal), { recursive: true });
  const fd = openSync(bp.journal, 'a');
  try {
    let off = 0;
    while (off < bytes.length) {
      const n = writeSync(fd, bytes, off, bytes.length - off, null);
      if (n <= 0) throw new Error('日志写入不完整');
      off += n;
    }
    fsyncSync(fd); // 确保掉盘/杀进程后完整帧落盘、半帧可被识别
  } finally {
    closeSync(fd);
  }
  return bytes.length;
}

// ---------------------------------------------------------------------------
// 备份盘上的载荷
// ---------------------------------------------------------------------------

function backupBlobPath(bp: BackupPaths, hash: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new SnapshotError('BAD_ARGS', `非法载荷哈希: ${hash}`);
  return join(bp.blobsDir, hash.slice(0, 2), hash);
}

/** 复制一份载荷到备份盘；已存在（内容寻址去重）则跳过。返回是否实际复制与字节数。 */
function shipBlob(bp: BackupPaths, sourceRoot: string, hash: string, size: number): { copied: boolean; bytes: number } {
  const dest = backupBlobPath(bp, hash);
  if (existsSync(dest)) return { copied: false, bytes: 0 };
  const src = blobPath(resolvePaths(sourceRoot), hash);
  if (!existsSync(src)) {
    throw new SnapshotError(
      'BACKUP_CORRUPT',
      `主库缺少待备份载荷 ${hash}；它本应被待发箱固定而保留。请先运行 check 排查主库损坏。`,
    );
  }
  mkdirSync(dirname(dest), { recursive: true });
  // 经 tmp 目录落盘后改名，避免备份盘上出现半截载荷文件
  const tmp = join(bp.tmpDir, `blob-${randomId()}.tmp`);
  mkdirSync(bp.tmpDir, { recursive: true });
  copyFileSync(src, tmp);
  const actual = statSync(tmp).size;
  if (actual !== size) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw new SnapshotError('BACKUP_CORRUPT', `载荷 ${hash} 复制后大小不符：期望 ${size}，实际 ${actual}`);
  }
  renameSync(tmp, dest);
  return { copied: true, bytes: size };
}

// ---------------------------------------------------------------------------
// backup init：班前带走基线
// ---------------------------------------------------------------------------

/**
 * 建立离线灾备基线。
 * - 备份盘必须是尚不存在或为空的新目录（防止误用/覆盖别的盘）；
 * - 复制主库当前全部载荷（含已淘汰未 GC 的载荷，整盘自包含）；
 * - 写盘身份 backup.json 与只追加日志的第一个“基线帧”；
 * - 在主库元数据登记备份盘路径与库 ID。
 */
export function runBackupInit(root: string, backupRoot: string): BackupInitReport {
  const meta0 = loadMeta(root);
  const libraryId = requireLibraryId(meta0);
  const bp = backupPaths(backupRoot);

  if (existsSync(bp.root)) {
    const entries = readdirSync(bp.root);
    if (entries.length > 0) {
      throw new SnapshotError(
        'BAD_ARGS',
        `备份盘目录非空，拒绝覆盖: ${bp.root}（请使用空目录或新盘；如需重建请手动清空）`,
      );
    }
  }
  mkdirSync(bp.root, { recursive: true });
  mkdirSync(bp.blobsDir, { recursive: true });
  mkdirSync(bp.tmpDir, { recursive: true });

  // 1) 复制主库全部载荷（按内容寻址，天然去重）
  const p = resolvePaths(root);
  let blobsCopied = 0;
  let blobBytesCopied = 0;
  if (existsSync(p.blobsDir)) {
    for (const shard of readdirSync(p.blobsDir, { withFileTypes: true })) {
      if (!shard.isDirectory() || !/^[0-9a-f]{2}$/.test(shard.name)) continue;
      const shardDir = join(p.blobsDir, shard.name);
      for (const ent of readdirSync(shardDir, { withFileTypes: true })) {
        if (!ent.isFile() || !/^[0-9a-f]{64}$/.test(ent.name)) continue;
        const src = join(shardDir, ent.name);
        const dest = join(bp.blobsDir, shard.name, ent.name);
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(src, dest);
        blobsCopied++;
        blobBytesCopied += statSync(dest).size;
      }
    }
  }

  const createdAt = nowIso();
  // 2) 盘身份（只写这一次）
  const identity: BackupIdentity = { format: BACKUP_FORMAT, libraryId, createdAt };
  writeFileSync(bp.metaFile, JSON.stringify(identity, null, 2), 'utf8');

  // 3) 基线帧：基线时刻的完整可见版本 + 淘汰审计 + 配置 + 序号
  const baseline: BackupBaselinePayload = {
    format: BACKUP_FORMAT,
    frame: 'baseline',
    libraryId,
    createdAt,
    config: { ...meta0.config },
    nextSeq: meta0.nextSeq,
    versions: meta0.versions.map((v) => ({ ...v })),
    evictions: meta0.evictions.map((e) => ({ ...e })),
  };
  appendFrame(bp, baseline);

  // 4) 在主库登记备份盘，并清退“基线已包含”的待发记录：
  //    基线帧已完整捕获这些版本及其引用的全部载荷，无需再作为保存帧重放。
  withMetaLock(root, (meta) => {
    meta.backup = { path: bp.root, libraryId, createdAt };
    const baselineSeqs = new Set<number>(meta.versions.map((v) => v.seq));
    for (const e of meta.evictions) baselineSeqs.add(e.seq);
    for (const entry of listOutbox(root)) {
      if (entry.libraryId === libraryId && baselineSeqs.has(entry.seq)) {
        removeOutboxEntry(root, entry.seq);
      }
    }
  });

  return {
    ok: true,
    backupRoot: bp.root,
    libraryId,
    baselineAt: createdAt,
    baselineVersions: meta0.versions.length,
    blobsCopied,
    blobBytesCopied,
    journalFrames: 1,
  };
}

// ---------------------------------------------------------------------------
// backup sync：接回后只在盘尾追加本班保存记录
// ---------------------------------------------------------------------------

export interface SyncOptions {
  /** 故障注入：在写第一帧保存日志的过程中 SIGKILL，制造盘尾半次保存 */
  faultTornJournal?: boolean;
}

/**
 * 把待发箱里的完整保存按序号顺序送到备份盘。
 * 幂等且只追加：
 * - 盘离线：直接报告 online=false，主库保存/回收不受影响；
 * - 先按 libraryId 配对，拒绝跨库投递；
 * - 先截断上一轮中断留下的盘尾半次保存（只截尾部坏帧）；
 * - 每条记录：缺啥补啥复制新载荷 → 盘尾 append 保存帧 → 确认后删待发记录。
 */
export function runBackupSync(root: string, options: SyncOptions = {}): BackupSyncReport {
  const meta0 = loadMeta(root);
  const libraryId = requireLibraryId(meta0);
  if (!meta0.backup) {
    throw new SnapshotError('BACKUP_NOT_CONFIGURED', '主库尚未登记备份盘，请先运行 backup init <备份盘目录>。');
  }
  const bp = backupPaths(meta0.backup.path);
  if (!isBackupOnline(bp.root)) {
    return {
      ok: true,
      backupRoot: bp.root,
      online: false,
      framesShipped: 0,
      blobsCopied: 0,
      blobBytesShipped: 0,
      journalBytesAppended: 0,
      tornFramesTruncated: 0,
      pendingOutbox: listOutbox(root).length,
      lastCompleteSeq: 0,
    };
  }

  const identity = readBackupIdentity(bp);
  if (identity.libraryId !== libraryId) {
    throw new SnapshotError(
      'BACKUP_MISMATCH',
      `备份盘属于另一个库（盘 libraryId=${identity.libraryId}，本库=${libraryId}），拒绝投递。`,
      { backupLibraryId: identity.libraryId, currentLibraryId: libraryId },
    );
  }

  // 先对账：丢弃从未发布成功的孤儿待发记录
  withMetaLock(root, (meta) => {
    reconcileOutbox(root, meta);
  });

  // 处理盘尾半次保存：截断到最后一次完整帧
  const beforeRead = readJournal(bp);
  const tornFramesTruncated = truncateTornFrames(bp, beforeRead);

  // 已完整落盘的保存帧序号集合（用于断点续传/幂等）
  const shippedSeqs = new Set<number>();
  let lastCompleteSeq = 0;
  for (const f of readJournal(bp).frames) {
    const frame = f as { frame?: string; seq?: number };
    if (frame.frame === 'save' && typeof frame.seq === 'number') {
      shippedSeqs.add(frame.seq);
      lastCompleteSeq = Math.max(lastCompleteSeq, frame.seq);
    }
  }

  // 清理“帧已确认落盘、但待发记录尚未删除”的残留（上一轮在追加帧后、删记录前崩溃）。
  // 完整帧既然已在盘上，这些记录就是过时的；不清会永久固定载荷、造成 GC 泄漏。
  for (const entry of listOutbox(root)) {
    if (entry.libraryId === libraryId && shippedSeqs.has(entry.seq)) {
      removeOutboxEntry(root, entry.seq);
    }
  }

  const entries = listOutbox(root).filter((e) => e.libraryId === libraryId && !shippedSeqs.has(e.seq));
  let framesShipped = 0;
  let blobsCopied = 0;
  let blobBytesShipped = 0;
  let journalBytesAppended = 0;

  for (const entry of entries) {
    // 1) 先送载荷（内容寻址，已在盘上的跳过）——满足“共用底图只传一份增量”
    const needed = new Map<string, number>();
    for (const v of [...entry.visibleAfter, ...entry.evicted]) {
      for (const f of v.files) if (!needed.has(f.hash)) needed.set(f.hash, f.size);
    }
    for (const [hash, size] of needed) {
      const r = shipBlob(bp, root, hash, size);
      if (r.copied) {
        blobsCopied++;
        blobBytesShipped += r.bytes;
      }
    }

    // 2) 盘尾追加保存帧（只追加，不改写任何历史帧）
    const payload = toSavePayload(entry);
    if (options.faultTornJournal && framesShipped === 0) {
      // 故障注入：只写半帧且不 fsync 完整提交，随即 SIGKILL
      writeTornFrame(bp, payload);
      process.kill(process.pid, 'SIGKILL');
      throw new Error('fault injection did not terminate');
    }
    journalBytesAppended += appendFrame(bp, payload);
    framesShipped++;
    lastCompleteSeq = Math.max(lastCompleteSeq, entry.seq);

    // 3) 完整帧落盘确认后，才删除待发记录（之后 GC 才可回收对应载荷）
    removeOutboxEntry(root, entry.seq);
  }

  return {
    ok: true,
    backupRoot: bp.root,
    online: true,
    framesShipped,
    blobsCopied,
    blobBytesShipped,
    journalBytesAppended,
    tornFramesTruncated,
    pendingOutbox: listOutbox(root).length,
    lastCompleteSeq,
  };
}

function toSavePayload(entry: OutboxEntry): BackupSavePayload {
  return {
    frame: 'save',
    libraryId: entry.libraryId,
    seq: entry.seq,
    version: entry.version,
    visibleAfter: entry.visibleAfter,
    evicted: entry.evicted,
    evictions: entry.evictions,
    nextSeqAfter: entry.nextSeqAfter,
    config: entry.config,
    createdAt: entry.createdAt,
  };
}

/** 故障注入专用：写一个缺少 COMMIT 的半帧（模拟接收进程中断）。 */
function writeTornFrame(bp: BackupPaths, payload: BackupSavePayload): void {
  const full = encodeFrame(payload).bytes;
  const partial = full.subarray(0, Math.max(HEADER_LEN + 16, Math.floor(full.length / 2)));
  mkdirSync(dirname(bp.journal), { recursive: true });
  const fd = openSync(bp.journal, 'a');
  try {
    writeSync(fd, partial, 0, partial.length, null);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// backup status
// ---------------------------------------------------------------------------

export function runBackupStatus(root: string): BackupStatusReport {
  const meta = loadMeta(root);
  const outboxPending = listOutbox(root).length;
  if (!meta.backup) {
    return { ok: true, configured: false, online: false, outboxPending };
  }
  const bp = backupPaths(meta.backup.path);
  const online = isBackupOnline(bp.root);
  if (!online) {
    return {
      ok: true,
      configured: true,
      backupRoot: bp.root,
      libraryId: meta.backup.libraryId,
      online: false,
      outboxPending,
    };
  }
  const identity = readBackupIdentity(bp);
  const read = readJournal(bp);
  let lastCompleteSeq = 0;
  for (const f of read.frames) {
    const frame = f as { frame?: string; seq?: number };
    if (frame.frame === 'save' && typeof frame.seq === 'number') {
      lastCompleteSeq = Math.max(lastCompleteSeq, frame.seq);
    }
  }
  let blobCount = 0;
  let blobBytes = 0;
  if (existsSync(bp.blobsDir)) {
    for (const shard of readdirSync(bp.blobsDir, { withFileTypes: true })) {
      if (!shard.isDirectory() || !/^[0-9a-f]{2}$/.test(shard.name)) continue;
      for (const ent of readdirSync(join(bp.blobsDir, shard.name), { withFileTypes: true })) {
        if (!ent.isFile() || !/^[0-9a-f]{64}$/.test(ent.name)) continue;
        blobCount++;
        blobBytes += statSync(join(bp.blobsDir, shard.name, ent.name)).size;
      }
    }
  }
  return {
    ok: true,
    configured: true,
    backupRoot: bp.root,
    libraryId: identity.libraryId,
    online: true,
    outboxPending,
    backupFrames: read.frames.length,
    lastCompleteSeq,
    blobCount,
    blobBytes,
    tornFrames: read.tornFrames,
  };
}

// ---------------------------------------------------------------------------
// backup recover：原库丢失后从备份盘重建
// ---------------------------------------------------------------------------

export interface RecoverOptions {
  /** 恢复到指定保存点的最新版本序号；缺省恢复到最后一次完整保存 */
  atSeq?: number;
}

/**
 * 从备份盘把库恢复到一个全新目录。
 * - 回放日志：基线帧 + 依次应用完整保存帧；盘尾半次保存被忽略并计数；
 * - 默认恢复点 = 最后一次完整保存（没有任何保存帧时为基线）；
 * - 也可用 --at-seq 选择本班任一次完整保存时的版本列表（含当时可见、后来被淘汰的版本）；
 * - 只物化恢复点可见版本引用的载荷到新库 blobs/，逐字节复制；
 * - 新库 nextSeq 接续备份点，恢复后可继续编号入库；备份盘登记一并重建。
 */
export function runBackupRecover(backupRoot: string, targetRoot: string, options: RecoverOptions = {}): BackupRecoverReport {
  const bp = backupPaths(backupRoot);
  if (!isBackupOnline(bp.root)) {
    throw new SnapshotError('BACKUP_OFFLINE', `备份盘不在线或不可读: ${bp.root}`);
  }
  const identity = readBackupIdentity(bp);
  const target = resolve(targetRoot);
  if (existsSync(target) && readdirSync(target).length > 0) {
    throw new SnapshotError('TARGET_EXISTS', `恢复目标目录已存在且非空: ${target}，请指定一个不存在或为空的新目录。`);
  }

  const read = readJournal(bp);
  // 计算每个完整保存点。archived 累积“截至该点曾完整保存、但已不在可见列表”的版本，
  // 因此即使某版本后来被淘汰，恢复到任一点时它的完整清单与素材都还在。
  const points: BackupPoint[] = [];
  let current: BackupPoint | null = null;
  for (const f of read.frames) {
    const frame = f as { frame?: string };
    if (frame.frame === 'baseline') {
      const b = f as BackupBaselinePayload;
      if (b.libraryId !== identity.libraryId) {
        throw new SnapshotError('BACKUP_CORRUPT', '基线帧 libraryId 与备份盘身份不一致');
      }
      current = {
        kind: 'baseline',
        seq: b.nextSeq - 1,
        config: { ...b.config },
        versions: b.versions.map((v) => ({ ...v })),
        // 基线帧只含当时可见版本；基线之前若已有淘汰审计，其载荷未随基线带走，
        // 故基线点的归档为空（班前基线的语义就是“基线时刻的完整状态”）。
        archived: [],
        evictions: b.evictions.map((e) => ({ ...e })),
        nextSeq: b.nextSeq,
        createdAt: b.createdAt,
      };
      points.push(current);
    } else if (frame.frame === 'save') {
      const s = f as BackupSavePayload;
      if (!current) throw new SnapshotError('BACKUP_CORRUPT', '保存帧之前缺少基线帧');
      const visibleSeqs = new Set(s.visibleAfter.map((v) => v.seq));
      // 上一点的可见版本中，凡是本点不再可见的，进入归档；再并入本帧显式携带的淘汰版本
      const archivedMap = new Map<number, VersionRecord>();
      for (const v of current.archived) archivedMap.set(v.seq, v);
      for (const v of current.versions) if (!visibleSeqs.has(v.seq)) archivedMap.set(v.seq, v);
      for (const v of s.evicted) archivedMap.set(v.seq, { ...v });
      current = {
        kind: 'save',
        seq: s.seq,
        config: { ...s.config },
        versions: s.visibleAfter.map((v) => ({ ...v })),
        archived: [...archivedMap.values()].sort((a, b) => a.seq - b.seq),
        evictions: [...current.evictions, ...s.evictions.map((e) => ({ ...e }))],
        nextSeq: s.nextSeqAfter,
        createdAt: s.createdAt,
      };
      points.push(current);
    } else {
      throw new SnapshotError('BACKUP_CORRUPT', `日志出现未知帧类型: ${String(frame.frame)}`);
    }
  }
  if (!current) {
    throw new SnapshotError('BACKUP_CORRUPT', '备份盘日志中没有任何完整帧，无法恢复。');
  }

  // 选择恢复点
  let point: BackupPoint;
  let isLatestPoint: boolean;
  if (options.atSeq === undefined) {
    point = points[points.length - 1];
    isLatestPoint = true;
  } else {
    const found = points.find((pt) => pt.kind === 'save' && pt.seq === options.atSeq);
    if (!found) {
      const available = points.filter((pt) => pt.kind === 'save').map((pt) => pt.seq).join(', ');
      throw new SnapshotError(
        'VERSION_NOT_FOUND',
        `备份盘中找不到序号为 ${options.atSeq} 的完整保存点。可用保存点：${available || '（无，仅有基线）'}。`,
      );
    }
    point = found;
    isLatestPoint = found === points[points.length - 1];
  }

  // 物化新库
  const tp = resolvePaths(target);
  mkdirSync(target, { recursive: true });
  mkdirSync(tp.locksDir, { recursive: true });
  mkdirSync(tp.blobsDir, { recursive: true });
  mkdirSync(tp.stagingDir, { recursive: true });
  mkdirSync(tp.outboxDir, { recursive: true });

  // 物化恢复点“可见 + 已淘汰归档”引用的全部载荷：保证本班任一次完整保存的素材都能取回。
  const allPointRecords = [...point.versions, ...point.archived];
  const needed = new Map<string, number>();
  for (const v of allPointRecords) for (const f of v.files) if (!needed.has(f.hash)) needed.set(f.hash, f.size);

  let filesRestored = 0;
  let bytesRestored = 0;
  for (const [hash, size] of needed) {
    const src = backupBlobPath(bp, hash);
    if (!existsSync(src)) {
      throw new SnapshotError('BACKUP_CORRUPT', `备份盘缺少恢复点引用的载荷: ${hash}`);
    }
    const actual = statSync(src).size;
    if (actual !== size) {
      throw new SnapshotError('BACKUP_CORRUPT', `备份载荷 ${hash} 大小不符：期望 ${size}，实际 ${actual}`);
    }
    const dest = join(tp.blobsDir, hash.slice(0, 2), hash);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    filesRestored++;
    bytesRestored += actual;
  }
  for (const v of allPointRecords) for (const f of v.files) validateRelativePath(f.path);

  // 只有“最后一个完整保存点”才能安全接续同一只追加盘：
  // 恢复到更早的保存点（时间点恢复）后继续保存，会产生与盘上已有后续帧同序号的新帧，
  // 破坏只追加顺序，故这类恢复库与原备份盘脱钩（不登记 backup），需要时另取新盘重建基线。
  const reattachBackup = isLatestPoint && point.kind === 'save';

  const meta: LibraryMeta = {
    format: 1,
    libraryId: identity.libraryId, // 保持库身份不变
    createdAt: nowIso(),
    config: { ...point.config },
    nextSeq: point.nextSeq, // 接续编号：恢复后下一次保存继续用该序号
    versions: point.versions.map((v) => ({ ...v })),
    archived: point.archived.map((v) => ({ ...v })),
    evictions: point.evictions.map((e) => ({ ...e })),
    leases: [],
    // 默认恢复（最后完整保存点）仍指向同一备份盘，后续保存可继续往盘尾追加；
    // 时间点恢复则不登记，避免序号冲突破坏只追加日志。
    backup: reattachBackup
      ? { path: bp.root, libraryId: identity.libraryId, createdAt: identity.createdAt }
      : undefined,
  };
  writeLibraryMeta(target, meta);

  return {
    ok: true,
    targetRoot: target,
    libraryId: identity.libraryId,
    point: { kind: point.kind, seq: point.seq },
    versions: point.versions.length,
    archivedVersions: point.archived.length,
    nextSeq: point.nextSeq,
    filesRestored,
    bytesRestored,
    tornFramesIgnored: read.tornFrames,
    backupDetached: !reattachBackup,
  };
}

/** 供 recover 写主库元数据（复用原子发布的临时文件 + rename 语义）。 */
function writeLibraryMeta(root: string, meta: LibraryMeta): void {
  const p = resolvePaths(root);
  const tmp = join(p.root, `library.json.tmp-${process.pid}-${randomId()}`);
  writeFileSync(tmp, JSON.stringify(meta, null, 2), 'utf8');
  renameSync(tmp, p.metaFile);
}

/** 校验给定备份盘日志的帧完整性（status/verify 用）。 */
export function inspectBackup(backupRoot: string): JournalRead {
  const bp = backupPaths(backupRoot);
  readBackupIdentity(bp);
  return readJournal(bp);
}
