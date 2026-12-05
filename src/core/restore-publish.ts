/**
 * 恢复发布的跨进程仲裁与“原子不覆盖”发布。
 *
 * 设计要点：
 * 1. 目标仲裁锁（claim lock）建在目标目录同级、库外，因此即使两个恢复来自
 *    **不同的快照库**，只要争用同一个目标路径，也会通过同一把 O_EXCL 锁互斥。
 *    锁文件记录持有者 PID/token；持有者被强杀后，后续进程按 PID 存活性自动接管。
 * 2. 发布语义为“不覆盖（no-clobber）”：目标路径只要已被任何进程创建——
 *    即使只是一个空目录——也原样保留，本次恢复返回 TARGET_EXISTS，绝不把内容
 *    写进别人的目录、也不覆盖/嵌套。
 * 3. Linux 使用 `mv -T --no-clobber`：其底层是 renameat2(RENAME_NOREPLACE)，
 *    目标已存在时内核直接返回 EEXIST（源原地保留），目标不存在时一次原子改名，
 *    因而胜方的整棵目录树要么完全可见、要么不存在，不存在“半截/空目录”窗口。
 *    非 Linux 平台回退到纯 Node 的 claim 仲裁 + stat + rename（同工具进程间仍严格
 *    互斥；无内核 NOREPLACE 时对非本工具进程的极端竞态做防御性检查）。
 */
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { isPidAlive, randomId, sleepMs } from './fs-util.js';
import { SnapshotError } from './types.js';

interface ClaimLockContent {
  pid: number;
  token: string;
  at: number;
}

export interface TargetClaimLock {
  path: string;
  token: string;
  release: () => void;
}

/** 目标仲裁锁的固定路径：与目标同目录、同名加后缀。 */
export function restoreClaimLockPath(targetAbs: string): string {
  return `${targetAbs}.restore-claim`;
}

/**
 * 获取目标路径的独占仲裁锁（O_EXCL 创建锁文件）。
 * 持有者进程已死、或锁文件损坏且超过宽限时间时，视为崩溃残留并接管。
 */
export function claimTargetLock(targetAbs: string, timeoutMs = 20_000): TargetClaimLock {
  const lockPath = restoreClaimLockPath(targetAbs);
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  for (;;) {
    const token = randomId('claim-');
    let fd: number | undefined;
    try {
      fd = openSync(lockPath, 'wx');
      const content: ClaimLockContent = { pid: process.pid, token, at: Date.now() };
      const buf = Buffer.from(JSON.stringify(content), 'utf8');
      let off = 0;
      while (off < buf.length) {
        const n = writeSync(fd, buf, off, buf.length - off);
        if (n <= 0) throw new Error('目标仲裁锁文件写入不完整');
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
            const cur = JSON.parse(readFileSync(lockPath, 'utf8') as string) as ClaimLockContent;
            if (cur.token === token) unlinkSync(lockPath);
          } catch {
            // 锁已被崩溃恢复逻辑接管/删除，忽略
          }
        },
      };
    } catch (err) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;

      let holder: ClaimLockContent | null = null;
      let lockMtime = 0;
      try {
        holder = JSON.parse(readFileSync(lockPath, 'utf8')) as ClaimLockContent;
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
        throw new SnapshotError(
          'LOCK_TIMEOUT',
          `获取恢复目标仲裁锁超时（${timeoutMs}ms）：${lockPath} 被存活进程 pid=${holder?.pid ?? '未知'} 持有。`,
        );
      }
      sleepMs(Math.min(40 + attempt * 25, 200));
      attempt++;
    }
  }
}

function targetExistsError(targetAbs: string): SnapshotError {
  return new SnapshotError(
    'TARGET_EXISTS',
    `目标路径已存在且已被其他进程抢先创建（恢复发布采用不覆盖语义，即使为空目录也原样保留）: ${targetAbs}。` +
      '本次恢复未发布，请指定另一个不存在的新目录。',
    { target: targetAbs },
  );
}

/**
 * 把完整的恢复临时目录原子发布为目标目录（不覆盖语义）。
 * 调用方必须已通过 {@link claimTargetLock} 持有该目标的仲裁锁。
 *
 * 成功：tmpDir 被一次原子改名成 targetAbs（整树同时可见），函数正常返回。
 * 失败（目标已被任何进程创建，即使为空）：tmpDir 原样保留，抛出 TARGET_EXISTS。
 */
export function publishRestoredTree(tmpDir: string, targetAbs: string): void {
  if (process.platform === 'linux') {
    // GNU mv -T --no-clobber：renameat2(RENAME_NOREPLACE) 的封装。
    // 成功改名与“因目标存在而跳过”通常都返回 0，因此用 tmpDir 是否还在区分结果；
    // mv 本身不可用（ENOENT）时回退到纯 Node 实现，其余非预期错误向上抛出。
    const r = spawnSync('mv', ['-T', '-n', tmpDir, targetAbs]);
    const mvMissing = r.error && (r.error as NodeJS.ErrnoException).code === 'ENOENT';
    if (r.error && !mvMissing) throw r.error;
    if (!r.error && (r.status === 0 || r.status === 1)) {
      if (!existsSync(tmpDir)) return; // 改名成功：整树已原子发布
      // tmpDir 仍在：被 no-clobber 拒绝（目标已存在，含空目录），原样保留
      throw targetExistsError(targetAbs);
    }
    if (!r.error && r.status !== null) {
      // 被信号杀死或其他异常状态：若目标已存在按不覆盖处理，否则抛出 mv 的真实错误
      if (existsSync(targetAbs)) throw targetExistsError(targetAbs);
      throw new Error(`mv -T -n 发布失败（status=${r.status}）：${String(r.stderr ?? r.stdout ?? '')}`);
    }
    nodeNoClobberRename(tmpDir, targetAbs); // mv 命令不存在时的回退
    return;
  }
  nodeNoClobberRename(tmpDir, targetAbs);
}

/** 纯 Node 回退：claim 锁已串行化本工具的所有恢复进程，再做防御性存在性检查。 */
function nodeNoClobberRename(tmpDir: string, targetAbs: string): void {
  if (existsSync(targetAbs)) throw targetExistsError(targetAbs);
  try {
    renameSync(tmpDir, targetAbs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // 部分平台对“改名到已存在空目录”报 EEXIST/ENOTEMPTY
    if (code === 'EEXIST' || code === 'ENOTEMPTY') throw targetExistsError(targetAbs);
    throw err;
  }
  // 无内核 NOREPLACE 的平台上，exists 与 rename 之间可能被非本工具进程抢先；
  // 若临时目录仍在，说明本次改名并未生效，按 TARGET_EXISTS 处理且不触碰对方目录。
  if (existsSync(tmpDir)) throw targetExistsError(targetAbs);
}
