import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, relative, sep } from 'node:path';

/** 计算文件的 sha256 与字节数（分块读取，避免把大文件整体载入内存）。 */
export function hashFile(filePath: string): { hash: string; size: number } {
  const fd = openSync(filePath, 'r');
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(1 << 16);
  let size = 0;
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
      size += n;
    }
  } finally {
    closeSync(fd);
  }
  return { hash: hash.digest('hex'), size };
}

/** 边复制边计算哈希：源文件 -> 目标文件，返回原始字节哈希与长度。 */
export function copyAndHash(src: string, dst: string): { hash: string; size: number } {
  mkdirSync(dirname(dst), { recursive: true });
  const inFd = openSync(src, 'r');
  const outFd = openSync(dst, 'w');
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(1 << 16);
  let size = 0;
  try {
    for (;;) {
      const n = readSync(inFd, buf, 0, buf.length, null);
      if (n === 0) break;
      writeSync(outFd, buf, 0, n);
      hash.update(buf.subarray(0, n));
      size += n;
    }
  } finally {
    closeSync(inFd);
    closeSync(outFd);
  }
  return { hash: hash.digest('hex'), size };
}

/** 确定性随机 ID（随机源，碰撞概率可忽略）。 */
export function randomId(prefix = ''): string {
  return `${prefix}${randomBytes(10).toString('hex')}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** 判断进程是否存活（用于崩溃后识别失效租约/锁）。EPERM 视为存活。 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 同步睡眠（Atomics.wait 在主线程也可阻塞，CLI 为同步架构）。 */
export function sleepMs(ms: number): void {
  if (ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

export interface PauseOptions {
  /** 暂停的最大毫秒数 */
  holdMs?: number;
  /**
   * 屏障文件：暂停开始时在 `<barrier>.ready` 放置就绪标记，
   * 然后等待屏障文件本身出现（测试写入该文件即放行），或 holdMs 超时后继续。
   */
  holdBarrier?: string;
}

/**
 * 确定性暂停点（供并发协作测试）：先写就绪标记再等待放行，
 * 等待方可以通过轮询 ready 文件精确等到本进程到达暂停点。
 */
export function pausePoint(options: PauseOptions): void {
  const holdMs = options.holdMs ?? 0;
  if (holdMs <= 0 && !options.holdBarrier) return;
  if (options.holdBarrier) {
    try {
      writeFileSync(`${options.holdBarrier}.ready`, `ready ${new Date().toISOString()}\n`);
    } catch {
      /* 就绪标记写失败不阻塞主流程 */
    }
  }
  const deadline = Date.now() + Math.max(holdMs, 0);
  for (;;) {
    if (options.holdBarrier && existsSync(options.holdBarrier)) break;
    if (Date.now() >= deadline) break;
    sleepMs(50);
  }
}

/**
 * 解析容量字符串：纯数字按字节；支持 B/K/KB/KiB、M/MB/MiB、G/GB/GiB，
 * 二进制前缀按 1024 进制。
 */
export function parseSize(input: string | number): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0 || !Number.isInteger(input)) {
      throw new Error(`容量必须是非负整数字节: ${String(input)}`);
    }
    return input;
  }
  const s = input.trim();
  const m = /^(\d+(?:\.\d+)?)\s*(B|K|KB|KiB|M|MB|MiB|G|GB|GiB)?$/i.exec(s);
  if (!m) throw new Error(`无法解析容量 "${input}"，示例: 1024、20KB、5MiB`);
  const value = Number(m[1]);
  const unit = (m[2] ?? 'B').toLowerCase();
  const mult =
    unit === 'b'
      ? 1
      : unit === 'k' || unit === 'kb' || unit === 'kib'
        ? 1024
        : unit === 'm' || unit === 'mb' || unit === 'mib'
          ? 1024 ** 2
          : unit === 'g' || unit === 'gb' || unit === 'gib'
            ? 1024 ** 3
            : 1;
  const bytes = Math.round(value * mult);
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error(`容量超出安全范围: ${input}`);
  return bytes;
}

/** 人类可读字节数。 */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[u]}`;
}

/** 递归收集目录下的全部普通文件（不跟随符号链接），返回绝对路径，按路径排序。 */
export function walkRegularFiles(dir: string): string[] {
  const out: string[] = [];
  const stack: string[] = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch (err) {
      throw new Error(`无法读取目录 ${cur}: ${(err as Error).message}`);
    }
    for (const ent of entries) {
      const full = `${cur}/${ent.name}`;
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        out.push(full);
      }
      // 符号链接、设备、套接字等一律忽略（需求只保存普通文件）
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

/** 目录字节总数（递归，按普通文件 stat.size 计）。 */
export function directoryBytes(dir: string): number {
  let total = 0;
  for (const f of walkRegularFiles(dir)) {
    total += statSync(f).size;
  }
  return total;
}

/** 把绝对路径转成库内相对 POSIX 路径，并做基本合法性校验。 */
export function toPosixRelative(baseDir: string, absPath: string): string {
  const rel = relative(baseDir, absPath).split(sep).join('/');
  validateRelativePath(rel);
  return rel;
}

/** 校验恢复/保存使用的相对路径：禁止绝对路径、盘符、`..` 穿越与 NUL。 */
export function validateRelativePath(rel: string): void {
  if (!rel || rel.includes('\0')) throw new Error(`非法路径: ${JSON.stringify(rel)}`);
  if (rel.startsWith('/')) throw new Error(`路径不允许是绝对路径: ${rel}`);
  if (/^[A-Za-z]:/.test(rel)) throw new Error(`路径不允许带盘符: ${rel}`);
  const parts = rel.split('/');
  if (parts.some((p) => p === '..')) throw new Error(`路径不允许包含 "..": ${rel}`);
  if (parts.some((p) => p === '')) throw new Error(`路径包含空段（多余斜杠）: ${rel}`);
}

/** 安全的文件名片段（用于暂存文件名，保留序号保证唯一）。 */
export function stagingFileName(index: number, relPath: string): string {
  const flat = relPath.replace(/[\\/]+/g, '__');
  const safe = flat.replace(/[^A-Za-z0-9._一-龥-]/g, '_').slice(0, 180) || 'file';
  return `${String(index).padStart(5, '0')}__${safe}`;
}

export function basenameOf(p: string): string {
  return basename(p);
}
