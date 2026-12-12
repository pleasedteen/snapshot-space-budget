/**
 * 本地灾备（DR）的磁盘布局与批次容器格式。
 *
 * 设计目标（对应灾备契约）：
 * - 基线是一份自包含、只读的完整起点（元数据快照 + 全部载荷副本）；
 * - 每次保存恰好产出一个批次，批次按提交序号严格有序；
 * - 批次是**单个不可变文件**（先写 *.tmp 再原子 rename），可直接拷贝/传输，
 *   便于统计“三批含清单合计传送字节”；
 * - 容器自带长度帧与整包 sha256 尾：末批传输中断（截断/半写）会被识别为
 *   无效批次，恢复时只落到最后一个完整连续批，而不会污染重建库；
 * - 载荷按原始字节原样内嵌（不压缩、不 base64 膨胀），64 KiB 文件就是 64 KiB。
 *
 * 容器二进制布局（小端）：
 *   magic(8) = "SNAPDRB1"
 *   headerLen(u32LE)
 *   headerUTF8(JSON: DrBatchManifest)
 *   payload[0].size 字节原始内容
 *   ...
 *   payload[n-1].size 字节原始内容
 *   trailer(32) = sha256(magic || headerLen || header || payloads)
 */
import { createHash } from 'node:crypto';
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
import { dirname, join } from 'node:path';
import { randomId } from '../fs-util.js';
import { SnapshotError } from '../types.js';
import type { DrBatchManifest } from '../types.js';

export const DR_STORE_FORMAT = 'snapshot-dr-store';
export const DR_BASELINE_FORMAT = 'snapshot-dr-baseline';
export const DR_BATCH_FORMAT = 'snapshot-dr-batch';
export const DR_LINK_FILE = 'dr-link.json';

const BATCH_MAGIC = Buffer.from('SNAPDRB1', 'ascii');
const TRAILER_LEN = 32;
const MAX_HEADER_LEN = 64 * 1024 * 1024; // 清单 JSON 上限 64 MiB（足够数万文件条目）

/** 灾备区标准路径。 */
export interface DrPaths {
  store: string;
  descriptor: string;
  baselineDir: string;
  baselineManifest: string;
  baselineBlobsDir: string;
  batchesDir: string;
  stateDir: string;
  pauseMarker: string;
}

export function drPaths(store: string): DrPaths {
  return {
    store,
    descriptor: join(store, 'dr.json'),
    baselineDir: join(store, 'baseline'),
    baselineManifest: join(store, 'baseline', 'baseline.json'),
    baselineBlobsDir: join(store, 'baseline', 'blobs'),
    batchesDir: join(store, 'batches'),
    stateDir: join(store, 'state'),
    pauseMarker: join(store, 'state', 'receive-paused.json'),
  };
}

/** 工作库内的灾备关联文件路径。 */
export function drLinkFile(root: string): string {
  return join(root, DR_LINK_FILE);
}

/** 正式批次文件名：6 位序号前缀 + batchId + .batch；临时/半截文件不匹配。 */
export function batchFileName(seq: number, batchId: string): string {
  return `${String(seq).padStart(6, '0')}-${batchId}.batch`;
}

const FINAL_BATCH_RE = /^(\d{6})-(batch-[0-9a-f]+)\.batch$/;

/** 从正式批次文件名解析序号；非最终命名（.tmp/.part 等）返回 null。 */
export function parseFinalBatchName(name: string): { seq: number; batchId: string } | null {
  const m = FINAL_BATCH_RE.exec(name);
  if (!m) return null;
  return { seq: Number(m[1]), batchId: m[2] };
}

/** 原子写 JSON 文件（同目录临时文件 + rename）。 */
export function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomId('')}`;
  const fd = openSync(tmp, 'w');
  try {
    const buf = Buffer.from(JSON.stringify(value, null, 2), 'utf8');
    writeAllFd(fd, buf);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

function writeAllFd(fd: number, buf: Buffer): void {
  // position 传 null：使用并推进 fd 当前文件偏移；off 是 buffer 内偏移，
  // 以正确处理短写。切勿把 off 当作文件 position（否则每次写都覆盖文件头）。
  let off = 0;
  while (off < buf.length) {
    const n = writeSync(fd, buf, off, buf.length - off, null);
    if (n <= 0) throw new Error('写入不完整');
    off += n;
  }
}

function readExactFd(fd: number, len: number): Buffer {
  const buf = Buffer.allocUnsafe(len);
  let off = 0;
  while (off < len) {
    const n = readSync(fd, buf, off, len - off, null);
    if (n <= 0) {
      throw new DrBatchFormatError(`批次容器意外结束：还需读取 ${len - off} B（已读 ${off}/${len}）`);
    }
    off += n;
  }
  return buf;
}

/** 批次容器格式错误/不完整（传输中断、截断、校验失败）。 */
export class DrBatchFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DrBatchFormatError';
  }
}

export interface BatchPayloadSource {
  hash: string;
  size: number;
  /** 原始载荷文件绝对路径（blobs/xx/<hash>） */
  sourcePath: string;
}

export interface WrittenBatch {
  batchFile: string;
  packageBytes: number;
  manifestBytes: number;
  payloadBytes: number;
}

/**
 * 把一个批次写成不可变容器：先写 <final>.tmp-* ，完整落盘并校验尾后原子 rename。
 * `fault='crash-mid-batch'` 用于灾备故障注入：写完第一个载荷的开头即 SIGKILL，
 * 留下半截临时文件，最终批次名不会出现。
 */
export function writeBatchPackage(
  finalPath: string,
  manifest: DrBatchManifest,
  payloads: BatchPayloadSource[],
  options: { fault?: 'crash-mid-batch' } = {},
): WrittenBatch {
  mkdirSync(dirname(finalPath), { recursive: true });
  const tmpPath = `${finalPath}.tmp-${process.pid}-${randomId('')}`;
  const fd = openSync(tmpPath, 'wx');
  const trailerHash = createHash('sha256');
  let payloadBytes = 0;
  let manifestBytes = 0;
  try {
    const magic = Buffer.from(BATCH_MAGIC);
    writeAllFd(fd, magic);
    trailerHash.update(magic);

    const header = Buffer.from(JSON.stringify(manifest), 'utf8');
    manifestBytes = header.length;
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(header.length, 0);
    writeAllFd(fd, lenBuf);
    trailerHash.update(lenBuf);
    writeAllFd(fd, header);
    trailerHash.update(header);

    const chunk = Buffer.allocUnsafe(1 << 16);
    for (let i = 0; i < payloads.length; i++) {
      const p = payloads[i];
      const inFd = openSync(p.sourcePath, 'r');
      let remaining = p.size;
      let written = 0;
      try {
        while (remaining > 0) {
          const want = Math.min(chunk.length, remaining);
          const n = readSync(inFd, chunk, 0, want, null);
          if (n <= 0) throw new DrBatchFormatError(`载荷源 ${p.hash} 长度不足：期望 ${p.size}，已读 ${written}`);
          writeAllFd(fd, chunk.subarray(0, n));
          trailerHash.update(chunk.subarray(0, n));
          remaining -= n;
          written += n;
          payloadBytes += n;

          // 故障注入：第一个载荷写入首个块后被 SIGKILL（模拟末批传输中断/进程被杀）
          if (options.fault === 'crash-mid-batch' && i === 0 && written >= 4096) {
            process.kill(process.pid, 'SIGKILL');
            throw new Error('fault injection did not terminate');
          }
        }
      } finally {
        closeSync(inFd);
      }
      // 源大小与清单一致性由调用方/读取方再校验；这里确认 stat 大小
      const actualSize = statSync(p.sourcePath).size;
      if (actualSize !== p.size) {
        throw new DrBatchFormatError(`载荷源 ${p.hash} 大小 ${actualSize} 与清单 ${p.size} 不一致`);
      }
    }

    const trailer = trailerHash.digest();
    writeAllFd(fd, trailer);
  } catch (err) {
    closeSync(fd);
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
  closeSync(fd);

  renameSync(tmpPath, finalPath);
  return { batchFile: finalPath, packageBytes: statSync(finalPath).size, manifestBytes, payloadBytes };
}

export interface InspectedBatch {
  file: string;
  name: string;
  seqFromName?: number;
  manifest?: DrBatchManifest;
  packageBytes: number;
  /** 容器结构、整包校验尾、逐载荷哈希全部通过 */
  valid: boolean;
  invalidReason?: string;
}

/**
 * 只读巡检一个批次包：完整流过容器并对每个内嵌载荷重算 sha256，
 * 同时核对整包 trailer。不抽取任何文件。
 */
export function inspectBatchFile(file: string): InspectedBatch {
  const name = file.split('/').pop()!;
  const named = parseFinalBatchName(name);
  const packageBytes = statSync(file).size;
  const base: InspectedBatch = { file, name, seqFromName: named?.seq, packageBytes, valid: false };

  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const magic = readExactFd(fd, BATCH_MAGIC.length);
    if (!magic.equals(BATCH_MAGIC)) throw new DrBatchFormatError('魔数不匹配，不是快照灾备批次包');

    const lenBuf = readExactFd(fd, 4);
    const headerLen = lenBuf.readUInt32LE(0);
    if (headerLen <= 0 || headerLen > MAX_HEADER_LEN) {
      throw new DrBatchFormatError(`清单长度非法: ${headerLen}`);
    }
    const headerBuf = readExactFd(fd, headerLen);
    let manifest: DrBatchManifest;
    try {
      manifest = JSON.parse(headerBuf.toString('utf8')) as DrBatchManifest;
    } catch (err) {
      throw new DrBatchFormatError(`清单 JSON 无法解析: ${(err as Error).message}`);
    }
    if (manifest.format !== DR_BATCH_FORMAT || manifest.version !== 1 || !manifest.commit?.version) {
      throw new DrBatchFormatError('批次清单结构不受支持');
    }
    if (!Number.isInteger(manifest.seq) || manifest.seq <= 0) throw new DrBatchFormatError('批次序号非法');
    if (named && named.seq !== manifest.seq) {
      throw new DrBatchFormatError(`文件名序号 ${named.seq} 与清单序号 ${manifest.seq} 不一致`);
    }
    if (!Array.isArray(manifest.payloads)) throw new DrBatchFormatError('批次缺少 payloads 列表');

    const trailerHash = createHash('sha256');
    trailerHash.update(BATCH_MAGIC);
    trailerHash.update(lenBuf);
    trailerHash.update(headerBuf);

    const chunk = Buffer.allocUnsafe(1 << 16);
    for (const p of manifest.payloads) {
      if (!/^[0-9a-f]{64}$/.test(p.hash) || !Number.isInteger(p.size) || p.size < 0) {
        throw new DrBatchFormatError(`载荷条目非法: ${JSON.stringify(p)}`);
      }
      const h = createHash('sha256');
      let remaining = p.size;
      while (remaining > 0) {
        const want = Math.min(chunk.length, remaining);
        const n = readSync(fd, chunk, 0, want, null);
        if (n <= 0) throw new DrBatchFormatError(`批次 ${manifest.seq} 载荷 ${p.hash.slice(0, 12)}… 传输截断`);
        h.update(chunk.subarray(0, n));
        trailerHash.update(chunk.subarray(0, n));
        remaining -= n;
      }
      const actualHash = h.digest('hex');
      if (actualHash !== p.hash) {
        throw new DrBatchFormatError(`批次 ${manifest.seq} 载荷 ${p.hash.slice(0, 12)}… 哈希不匹配（传输损坏）`);
      }
    }

    const trailer = readExactFd(fd, TRAILER_LEN);
    const expectedTrailer = trailerHash.digest();
    if (!trailer.equals(expectedTrailer)) {
      throw new DrBatchFormatError('整包 sha256 校验尾不匹配（包被截断或损坏）');
    }
    // 容器不应有多余字节
    const rest = readSync(fd, chunk, 0, 1, null);
    if (rest > 0) throw new DrBatchFormatError('批次容器尾部存在多余字节');

    return { ...base, manifest, valid: true };
  } catch (err) {
    return { ...base, invalidReason: err instanceof Error ? err.message : String(err) };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * 把批次内嵌载荷抽取到目标库 blobs 目录（内容寻址、临时文件 + 原子 rename），
 * 边写边校验哈希/大小。已存在且完好的目标载荷直接跳过（幂等）。
 * 调用方随后仍应按版本清单核对全部引用哈希。
 */
export function extractBatchPayloads(file: string, destBlobsDir: string): {
  manifest: DrBatchManifest;
  extracted: string[];
  skippedExisting: string[];
} {
  const inspected = inspectBatchFile(file);
  if (!inspected.valid || !inspected.manifest) {
    throw new SnapshotError('DR_BATCH_INVALID', `批次包无效，无法应用: ${file}（${inspected.invalidReason}）`, {
      file,
      reason: inspected.invalidReason,
    });
  }
  const manifest = inspected.manifest;
  const extracted: string[] = [];
  const skippedExisting: string[] = [];

  // 重新顺序流过容器并落盘（inspect 已保证完整与哈希；这里按帧读取）
  const fd = openSync(file, 'r');
  try {
    readExactFd(fd, BATCH_MAGIC.length);
    const lenBuf = readExactFd(fd, 4);
    const headerLen = lenBuf.readUInt32LE(0);
    readExactFd(fd, headerLen); // 头已在 inspect 中解析校验

    const chunk = Buffer.allocUnsafe(1 << 16);
    for (const p of manifest.payloads) {
      const destDir = join(destBlobsDir, p.hash.slice(0, 2));
      const dest = join(destDir, p.hash);
      mkdirSync(destDir, { recursive: true });

      // 目标已存在：快速核对大小（哈希在 inspect 阶段已随包验证；目标为内容寻址不可变文件）
      try {
        if (statSync(dest).size === p.size) {
          // 仍需把容器字节跳过
          skipBytes(fd, p.size, chunk);
          skippedExisting.push(p.hash);
          continue;
        }
      } catch {
        /* 不存在，继续抽取 */
      }

      const tmpDest = `${dest}.extract-${process.pid}-${randomId('')}`;
      const outFd = openSync(tmpDest, 'wx');
      const h = createHash('sha256');
      let remaining = p.size;
      try {
        while (remaining > 0) {
          const want = Math.min(chunk.length, remaining);
          const n = readSync(fd, chunk, 0, want, null);
          if (n <= 0) throw new DrBatchFormatError(`抽取时批次 ${manifest.seq} 载荷截断`);
          writeAllFd(outFd, chunk.subarray(0, n));
          h.update(chunk.subarray(0, n));
          remaining -= n;
        }
      } finally {
        closeSync(outFd);
      }
      if (h.digest('hex') !== p.hash) {
        try { unlinkSync(tmpDest); } catch { /* ignore */ }
        throw new DrBatchFormatError(`抽取载荷 ${p.hash} 哈希校验失败`);
      }
      if (statSync(tmpDest).size !== p.size) {
        try { unlinkSync(tmpDest); } catch { /* ignore */ }
        throw new DrBatchFormatError(`抽取载荷 ${p.hash} 大小校验失败`);
      }
      renameSync(tmpDest, dest);
      extracted.push(p.hash);
    }
    readExactFd(fd, TRAILER_LEN); // 跳过校验尾
  } finally {
    closeSync(fd);
  }

  return { manifest, extracted, skippedExisting };
}

function skipBytes(fd: number, size: number, chunk: Buffer): void {
  let remaining = size;
  while (remaining > 0) {
    const want = Math.min(chunk.length, remaining);
    const n = readSync(fd, chunk, 0, want, null);
    if (n <= 0) throw new DrBatchFormatError('跳过载荷时容器意外结束');
    remaining -= n;
  }
}

/** 枚举灾备区 batches/ 下全部正式批次并逐个完整巡检（按文件名排序）。 */
export function enumerateBatches(batchesDir: string): InspectedBatch[] {
  let names: string[] = [];
  try {
    names = readdirNames(batchesDir);
  } catch {
    return [];
  }
  const finals = names
    .filter((n) => parseFinalBatchName(n))
    .sort((a, b) => a.localeCompare(b));
  return finals.map((n) => inspectBatchFile(join(batchesDir, n)));
}

/** 统计 batches/ 目录中未完成的临时/半截文件（*.tmp-* 等）。 */
export function listPartialBatchTemps(batchesDir: string): Array<{ name: string; size: number }> {
  let names: string[] = [];
  try {
    names = readdirNames(batchesDir);
  } catch {
    return [];
  }
  const out: Array<{ name: string; size: number }> = [];
  for (const n of names) {
    if (parseFinalBatchName(n)) continue;
    try {
      out.push({ name: n, size: statSync(join(batchesDir, n)).size });
    } catch {
      /* 竞态消失 */
    }
  }
  return out;
}

function readdirNames(dir: string): string[] {
  return readdirSync(dir);
}
