/**
 * 打包载荷存储（pack / volume store）。
 *
 * 逻辑模型不变：每个素材仍以 sha256 为内容身份、按原始字节去重；
 * 物理上多个逻辑载荷可以顺序拼接进一个自描述的“卷”文件：
 *
 *   <root>/blobs/packs/vol-000001.pack
 *
 * 卷文件布局（全部小端）：
 *   头部  8B magic "SNAPPK01" | u32 version(=1) | u32 seq
 *   数据区 对每个条目：32B sha256 摘要 | u64 原始字节数 | 原始字节
 *   索引区 8B magic "SNAPIDX1" | u32 条目数
 *          每条目：32B sha256 | u64 数据起始偏移 | u64 原始字节数
 *   尾注  u64 索引区起始偏移 | 4B magic "PKFT"
 *
 * 卷文件一次写完整（临时文件 + 原子 rename），因此：
 * - 卷本身可被独立扫描出全部哈希→位置映射，不依赖 library.json；
 * - 压缩搬运时新卷先完整落盘并校验，再删旧卷，崩溃只留下可对账的残留。
 */
import {
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { hashFile, randomId } from './fs-util.js';

export const PACK_DIR_NAME = 'packs';
export const PACK_FILE_RE = /^vol-(\d{6})\.pack$/;
export const PACK_MAGIC = Buffer.from('SNAPPK01');
export const PACK_INDEX_MAGIC = Buffer.from('SNAPIDX1');
export const PACK_FOOTER_MAGIC = Buffer.from('PKFT');
export const PACK_FORMAT_VERSION = 1;
const HASH_LEN = 32;
const U32 = 4;
const U64 = 8;

/** 卷内一个逻辑条目的位置（offset 指向原始数据起始，不含记录头）。 */
export interface PackEntry {
  hash: string;
  offset: number;
  size: number;
}

export interface PackIndex {
  path: string;
  name: string;
  seq: number;
  /** 卷文件实际字节数 */
  size: number;
  entries: PackEntry[];
}

/** 磁盘上扫描到的卷（索引可能损坏，此时 index 为 null 并带错误）。 */
export interface PackScanInfo {
  path: string;
  name: string;
  seq: number;
  size: number;
  index: PackIndex | null;
  indexError?: string;
}

/** 一个逻辑载荷的物理位置（扁平单文件或卷内区间）。 */
export type BlobLocation =
  | { kind: 'flat'; hash: string; size: number; path: string }
  | { kind: 'pack'; hash: string; size: number; pack: PackIndex; entry: PackEntry };

// ---------------------------------------------------------------------------
// 基础二进制读写
// ---------------------------------------------------------------------------

function readExact(fd: number, buf: Buffer, offsetInBuf: number, length: number, filePos: number): void {
  let read = 0;
  while (read < length) {
    const n = readSync(fd, buf, offsetInBuf + read, length - read, filePos + read);
    if (n === 0) throw new Error(`卷文件意外结束（需要 ${length} B，读到 ${read} B）`);
    read += n;
  }
}

function writeAll(fd: number, buf: Buffer): void {
  let off = 0;
  while (off < buf.length) {
    const n = writeSync(fd, buf, off, buf.length - off);
    if (n <= 0) throw new Error('卷文件写入不完整');
    off += n;
  }
}

function u32le(n: number): Buffer {
  const b = Buffer.allocUnsafe(U32);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}

function u64le(n: number): Buffer {
  const b = Buffer.allocUnsafe(U64);
  b.writeBigUInt64LE(BigInt(Math.floor(n)), 0);
  return b;
}

function readU32le(buf: Buffer, off: number): number {
  return buf.readUInt32LE(off);
}

function readU64le(buf: Buffer, off: number): number {
  return Number(buf.readBigUInt64LE(off));
}

function hashHexToBuf(hash: string): Buffer {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`非法 sha256: ${hash}`);
  return Buffer.from(hash, 'hex');
}

/** 带字节计数的输出包装，用于记录每个条目的数据偏移。 */
class CountingWriter {
  private written = 0;
  constructor(private readonly fd: number) {}
  write(buf: Buffer): void {
    writeAll(this.fd, buf);
    this.written += buf.length;
  }
  position(): number {
    return this.written;
  }
}

// ---------------------------------------------------------------------------
// 卷路径与扫描
// ---------------------------------------------------------------------------

export function packsDirOf(blobsDir: string): string {
  return join(blobsDir, PACK_DIR_NAME);
}

export function packFileName(seq: number): string {
  return `vol-${String(seq).padStart(6, '0')}.pack`;
}

export function packPathForSeq(blobsDir: string, seq: number): string {
  return join(packsDirOf(blobsDir), packFileName(seq));
}

/** 扫描 packs 目录：返回正式卷（带索引）与其他临时/残留文件字节数。 */
export function scanPackFiles(blobsDir: string): {
  packs: PackScanInfo[];
  packBytes: number;
  tempFiles: string[];
  tempBytes: number;
} {
  const dir = packsDirOf(blobsDir);
  const packs: PackScanInfo[] = [];
  const tempFiles: string[] = [];
  let packBytes = 0;
  let tempBytes = 0;

  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return { packs, packBytes, tempFiles, tempBytes };
  }

  for (const name of names.sort()) {
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const m = PACK_FILE_RE.exec(name);
    if (!m) {
      tempFiles.push(full);
      tempBytes += st.size;
      continue;
    }
    const seq = Number(m[1]);
    packBytes += st.size;
    let index: PackIndex | null = null;
    let indexError: string | undefined;
    try {
      index = readPackIndex(full);
    } catch (err) {
      indexError = err instanceof Error ? err.message : String(err);
    }
    packs.push({ path: full, name, seq, size: st.size, index, indexError });
  }

  return { packs, packBytes, tempFiles, tempBytes };
}

/** 读取并解析卷尾索引。 */
export function readPackIndex(file: string): PackIndex {
  const fd = openSync(file, 'r');
  try {
    let stSize = 0;
    try {
      stSize = statSync(file).size;
    } catch {
      /* ignore */
    }
    const minSize =
      PACK_MAGIC.length + U32 + U32 + PACK_INDEX_MAGIC.length + U32 + U64 + PACK_FOOTER_MAGIC.length + U64;
    if (stSize < minSize) throw new Error('卷文件过小');

    const footer = Buffer.alloc(U64 + PACK_FOOTER_MAGIC.length);
    readExact(fd, footer, 0, footer.length, stSize - footer.length);
    const indexStart = readU64le(footer, 0);
    const footerMagic = footer.subarray(U64, U64 + PACK_FOOTER_MAGIC.length);
    if (!footerMagic.equals(PACK_FOOTER_MAGIC)) throw new Error('卷尾魔数不匹配');
    if (indexStart <= 0 || indexStart + PACK_INDEX_MAGIC.length + U32 > stSize - footer.length) {
      throw new Error(`卷索引偏移越界: ${indexStart}`);
    }

    const head = Buffer.alloc(PACK_INDEX_MAGIC.length + U32);
    readExact(fd, head, 0, head.length, indexStart);
    if (!head.subarray(0, PACK_INDEX_MAGIC.length).equals(PACK_INDEX_MAGIC)) {
      throw new Error('卷索引魔数不匹配');
    }
    const count = readU32le(head, PACK_INDEX_MAGIC.length);
    const entryRecLen = HASH_LEN + U64 + U64;
    const indexBody = Buffer.alloc(count * entryRecLen);
    readExact(fd, indexBody, 0, indexBody.length, indexStart + head.length);

    const entries: PackEntry[] = [];
    for (let i = 0; i < count; i++) {
      const off = i * entryRecLen;
      const hash = indexBody.subarray(off, off + HASH_LEN).toString('hex');
      const dataOffset = readU64le(indexBody, off + HASH_LEN);
      const size = readU64le(indexBody, off + HASH_LEN + U64);
      if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`卷索引第 ${i} 条哈希非法`);
      if (dataOffset < PACK_MAGIC.length + U32 + U32 || dataOffset + size > indexStart) {
        throw new Error(`卷索引第 ${i} 条区间越界`);
      }
      entries.push({ hash, offset: dataOffset, size });
    }

    const header = Buffer.alloc(PACK_MAGIC.length + U32 + U32);
    readExact(fd, header, 0, header.length, 0);
    if (!header.subarray(0, PACK_MAGIC.length).equals(PACK_MAGIC)) throw new Error('卷头魔数不匹配');
    const version = readU32le(header, PACK_MAGIC.length);
    if (version !== PACK_FORMAT_VERSION) throw new Error(`不支持的卷格式版本 ${version}`);
    const seq = readU32le(header, PACK_MAGIC.length + U32);

    return { path: file, name: file.split('/').pop() ?? file, seq, size: stSize, entries };
  } finally {
    closeSync(fd);
  }
}

/** 计算给定条目大小写入新卷后的精确文件字节数（用于搬运前峰值预检）。 */
export function packFileSizeFor(entrySizes: number[]): number {
  const headerLen = PACK_MAGIC.length + U32 + U32;
  const dataRecordOverhead = HASH_LEN + U64; // 每条数据记录头（哈希+大小）
  const indexHeaderLen = PACK_INDEX_MAGIC.length + U32;
  const indexEntryLen = HASH_LEN + U64 + U64;
  const footerLen = U64 + PACK_FOOTER_MAGIC.length;
  const dataBytes = entrySizes.reduce((a, b) => a + b, 0);
  return (
    headerLen +
    dataBytes +
    dataRecordOverhead * entrySizes.length +
    indexHeaderLen +
    indexEntryLen * entrySizes.length +
    footerLen
  );
}

/** 返回当前 packs 目录中最大卷序号 +1（无卷时为 1）。 */
export function nextPackSeq(blobsDir: string): number {
  let maxSeq = 0;
  try {
    for (const name of readdirSync(packsDirOf(blobsDir))) {
      const m = PACK_FILE_RE.exec(name);
      if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
    }
  } catch {
    /* 目录尚不存在 */
  }
  return maxSeq + 1;
}

// ---------------------------------------------------------------------------
// 卷写入
// ---------------------------------------------------------------------------

export interface PackWriteEntry {
  hash: string;
  size: number;
  /** 把本条目的原始字节分块交给 sink（sink 负责落盘并计数），返回实际内容 sha256/字节数。 */
  pump: (sink: (buf: Buffer) => void) => { hash: string; size: number };
}

/**
 * 把若干条目写成一个完整卷：先写同目录临时文件，完成后原子 rename，
 * 再独立解析并巡检区间哈希。返回卷索引。
 */
export function writePackAtomically(blobsDir: string, seq: number, entries: PackWriteEntry[]): PackIndex {
  const dir = packsDirOf(blobsDir);
  mkdirSync(dir, { recursive: true });
  const finalPath = packPathForSeq(blobsDir, seq);
  const tmpPath = `${finalPath}.tmp-${process.pid}-${randomId('pack-')}`;

  const fd = openSync(tmpPath, 'w');
  const w = new CountingWriter(fd);
  const indexRecords: Array<{ hash: string; offset: number; size: number }> = [];
  try {
    w.write(PACK_MAGIC);
    w.write(u32le(PACK_FORMAT_VERSION));
    w.write(u32le(seq));

    for (const e of entries) {
      // 记录头（哈希 + 大小）之后即为原始数据起点
      w.write(hashHexToBuf(e.hash));
      w.write(u64le(e.size));
      const dataOffset = w.position();
      const actual = e.pump((buf) => w.write(buf));
      if (actual.hash !== e.hash) {
        throw new Error(`卷条目内容哈希不匹配：期望 ${e.hash}，实际 ${actual.hash}`);
      }
      if (actual.size !== e.size) {
        throw new Error(`卷条目大小不匹配：期望 ${e.size}，实际 ${actual.size}`);
      }
      indexRecords.push({ hash: e.hash, offset: dataOffset, size: e.size });
    }

    const indexStart = w.position();
    w.write(PACK_INDEX_MAGIC);
    w.write(u32le(entries.length));
    for (const r of indexRecords) {
      w.write(hashHexToBuf(r.hash));
      w.write(u64le(r.offset));
      w.write(u64le(r.size));
    }
    w.write(u64le(indexStart));
    w.write(PACK_FOOTER_MAGIC);
  } finally {
    closeSync(fd);
  }

  renameSync(tmpPath, finalPath);
  const index = readPackIndex(finalPath);
  const bad = verifyPackIndex(index);
  if (bad.length > 0) {
    try {
      unlinkSync(finalPath);
    } catch {
      /* ignore */
    }
    throw new Error(`新卷校验失败: ${bad.map((b) => `${b.hash.slice(0, 12)}:${b.reason}`).join('; ')}`);
  }
  return index;
}

/** 分块复制一个普通文件到 sink，同时计算 sha256 与字节数。 */
export function hashAndCopyFile(srcPath: string, sink: (buf: Buffer) => void): { hash: string; size: number } {
  const inFd = openSync(srcPath, 'r');
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(1 << 16);
  let size = 0;
  try {
    for (;;) {
      const n = readSync(inFd, buf, 0, buf.length, null);
      if (n === 0) break;
      const chunk = buf.subarray(0, n);
      sink(chunk);
      hash.update(chunk);
      size += n;
    }
  } finally {
    closeSync(inFd);
  }
  return { hash: hash.digest('hex'), size };
}

/** 分块复制卷内一个区间到 sink，同时计算 sha256 与字节数。 */
export function hashAndCopyPackRange(
  packPath: string,
  entry: PackEntry,
  sink: (buf: Buffer) => void,
): { hash: string; size: number } {
  const inFd = openSync(packPath, 'r');
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(1 << 16);
  let remaining = entry.size;
  let filePos = entry.offset;
  let size = 0;
  try {
    while (remaining > 0) {
      const want = Math.min(buf.length, remaining);
      const n = readSync(inFd, buf, 0, want, filePos);
      if (n === 0) throw new Error(`卷区间读取提前结束: ${packPath}#${entry.hash.slice(0, 12)}`);
      const chunk = buf.subarray(0, n);
      sink(chunk);
      hash.update(chunk);
      size += n;
      remaining -= n;
      filePos += n;
    }
  } finally {
    closeSync(inFd);
  }
  return { hash: hash.digest('hex'), size };
}

/** 从若干“源文件”（保存暂存副本）构建一个卷（调用方已按目标大小分批）。 */
export function writePackFromStageFiles(
  blobsDir: string,
  seq: number,
  items: Array<{ hash: string; size: number; stagePath: string }>,
): PackIndex {
  return writePackAtomically(
    blobsDir,
    seq,
    items.map((it) => ({
      hash: it.hash,
      size: it.size,
      pump: (sink) => hashAndCopyFile(it.stagePath, sink),
    })),
  );
}

/** 从旧卷的若干区间（压缩搬运）构建一个新卷。 */
export function writePackFromRanges(
  blobsDir: string,
  seq: number,
  oldPack: PackIndex,
  entries: PackEntry[],
): PackIndex {
  return writePackAtomically(
    blobsDir,
    seq,
    entries.map((e) => ({
      hash: e.hash,
      size: e.size,
      pump: (sink) => hashAndCopyPackRange(oldPack.path, e, sink),
    })),
  );
}

/** 分块复制一个普通文件到输出 fd，同时计算 sha256 与字节数（恢复扁平载荷用）。 */
export function pumpFileToFd(srcPath: string, outFd: number): { hash: string; size: number } {
  return hashAndCopyFile(srcPath, (chunk) => writeAll(outFd, chunk));
}

/** 分块复制卷内一个区间到输出 fd，同时计算 sha256 与字节数（恢复卷载荷用）。 */
export function pumpPackRangeToFd(packPath: string, entry: PackEntry, outFd: number): { hash: string; size: number } {
  return hashAndCopyPackRange(packPath, entry, (chunk) => writeAll(outFd, chunk));
}

// ---------------------------------------------------------------------------
// 卷校验 / 读取到目标
// ---------------------------------------------------------------------------

export interface PackEntryProblem {
  hash: string;
  reason: 'hash-mismatch' | 'size-mismatch' | 'read-error';
  detail: string;
}

/** 重算卷内全部条目的区间哈希，返回问题列表（空=完好）。 */
export function verifyPackIndex(index: PackIndex): PackEntryProblem[] {
  const problems: PackEntryProblem[] = [];
  const fd = openSync(index.path, 'r');
  const buf = Buffer.allocUnsafe(1 << 16);
  try {
    for (const e of index.entries) {
      const hash = createHash('sha256');
      let remaining = e.size;
      let pos = e.offset;
      let size = 0;
      try {
        while (remaining > 0) {
          const want = Math.min(buf.length, remaining);
          const n = readSync(fd, buf, 0, want, pos);
          if (n === 0) throw new Error('unexpected EOF');
          hash.update(buf.subarray(0, n));
          size += n;
          remaining -= n;
          pos += n;
        }
      } catch (err) {
        problems.push({ hash: e.hash, reason: 'read-error', detail: (err as Error).message });
        continue;
      }
      if (size !== e.size) problems.push({ hash: e.hash, reason: 'size-mismatch', detail: `期望 ${e.size} 实际 ${size}` });
      const actual = hash.digest('hex');
      if (actual !== e.hash) {
        problems.push({ hash: e.hash, reason: 'hash-mismatch', detail: `期望 ${e.hash} 实际 ${actual}` });
      }
    }
  } finally {
    closeSync(fd);
  }
  return problems;
}

/** 把任意位置的逻辑载荷复制到目标文件路径（恢复用），返回源内容哈希/大小。 */
export function copyLocationTo(destPath: string, loc: BlobLocation): { hash: string; size: number } {
  mkdirSync(dirname(destPath), { recursive: true });
  const outFd = openSync(destPath, 'w');
  try {
    if (loc.kind === 'flat') {
      return pumpFileToFd(loc.path, outFd);
    }
    return pumpPackRangeToFd(loc.pack.path, loc.entry, outFd);
  } finally {
    closeSync(outFd);
  }
}

// ---------------------------------------------------------------------------
// 统一位置索引：扁平哈希文件 + 卷条目（同一哈希多处时取卷序号最大者）
// ---------------------------------------------------------------------------

/**
 * 扫描整个正式载荷区，建立 hash → 物理位置映射。
 * 扁平布局：blobs/ab/<hash>；卷布局：blobs/packs/vol-*.pack 索引。
 */
export function buildLocationIndex(blobsDir: string): Map<string, BlobLocation> {
  const map = new Map<string, BlobLocation>();

  let shards: string[] = [];
  try {
    shards = readdirSync(blobsDir);
  } catch {
    return map;
  }
  for (const shardName of shards) {
    const shardDir = join(blobsDir, shardName);
    let st;
    try {
      st = statSync(shardDir);
    } catch {
      continue;
    }
    if (!st.isDirectory() || !/^[0-9a-f]{2}$/.test(shardName)) continue;
    let files: string[] = [];
    try {
      files = readdirSync(shardDir);
    } catch {
      continue;
    }
    for (const name of files) {
      if (!/^[0-9a-f]{64}$/.test(name)) continue;
      const full = join(shardDir, name);
      let size = 0;
      try {
        size = statSync(full).size;
      } catch {
        continue;
      }
      if (!map.has(name)) map.set(name, { kind: 'flat', hash: name, size, path: full });
    }
  }

  // 卷条目（新卷序号优先，覆盖压缩搬运重叠期的旧位置）
  const scanned = scanPackFiles(blobsDir);
  for (const p of scanned.packs) {
    if (!p.index) continue;
    for (const e of p.index.entries) {
      const existing = map.get(e.hash);
      if (!existing || (existing.kind === 'pack' && p.seq > existing.pack.seq)) {
        map.set(e.hash, { kind: 'pack', hash: e.hash, size: e.size, pack: p.index, entry: e });
      }
    }
  }
  return map;
}

export type LocationIntegrity =
  | { ok: true }
  | { ok: false; reason: 'missing' | 'hash-mismatch' | 'size-mismatch'; actualHash?: string; actualSize?: number };

/** 校验某个位置上的载荷是否与期望哈希/大小一致（保存复用前规则，卷/扁平通用）。 */
export function verifyLocation(loc: BlobLocation, expectedHash: string, expectedSize: number): LocationIntegrity {
  try {
    if (loc.kind === 'flat') {
      let h;
      try {
        h = hashFile(loc.path);
      } catch {
        return { ok: false, reason: 'missing' };
      }
      if (h.size !== expectedSize) return { ok: false, reason: 'size-mismatch', actualHash: h.hash, actualSize: h.size };
      if (h.hash !== expectedHash) return { ok: false, reason: 'hash-mismatch', actualHash: h.hash, actualSize: h.size };
      return { ok: true };
    }
    if (loc.entry.size !== expectedSize) {
      return { ok: false, reason: 'size-mismatch', actualSize: loc.entry.size };
    }
    const problems = verifyPackIndex(loc.pack).filter((p) => p.hash === expectedHash);
    const mine = problems[0];
    if (mine) {
      return {
        ok: false,
        reason: mine.reason === 'size-mismatch' ? 'size-mismatch' : 'hash-mismatch',
        actualSize: loc.entry.size,
        actualHash: mine.detail,
      };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: 'hash-mismatch', actualHash: `read-error: ${(err as Error).message}` };
  }
}

/** 删除一个卷文件（不存在视为成功）。 */
export function deletePackFile(packPath: string): void {
  try {
    unlinkSync(packPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/**
 * 创建一个带“每卷只全量巡检一次”缓存的位置校验器。
 * 保存时可能连续复用同一卷内的大量条目；若每条都重算整卷区间哈希会退化为
 * O(条目数 × 卷大小)，这里按卷路径缓存 `verifyPackIndex` 结果，保证复用前
 * 对每个被复用条目所在区间都有 sha256+大小校验，而每卷只哈希一遍。
 */
export function createLocationVerifier(): (loc: BlobLocation, expectedHash: string, expectedSize: number) => LocationIntegrity {
  const packProblems = new Map<string, PackEntryProblem[]>();
  return (loc: BlobLocation, expectedHash: string, expectedSize: number): LocationIntegrity => {
    if (loc.kind === 'flat') return verifyLocation(loc, expectedHash, expectedSize);
    if (loc.entry.size !== expectedSize) {
      return { ok: false, reason: 'size-mismatch', actualSize: loc.entry.size };
    }
    let problems = packProblems.get(loc.pack.path);
    if (!problems) {
      problems = verifyPackIndex(loc.pack);
      packProblems.set(loc.pack.path, problems);
    }
    const mine = problems.find((p) => p.hash === expectedHash);
    if (mine) {
      return {
        ok: false,
        reason: mine.reason === 'size-mismatch' ? 'size-mismatch' : 'hash-mismatch',
        actualSize: loc.entry.size,
        actualHash: mine.detail,
      };
    }
    return { ok: true };
  };
}
