/**
 * 可续跑恢复任务（大版本恢复）。
 *
 * 与一次性 `restore` 命令的区别：
 * - 启动时从库的**当前可见列表**选定版本，并把版本完整清单与目标目录一起
 *   固化到任务记录 `tasks/<taskId>/task.json`（任务身份 = taskId）；
 * - 任务工作文件落在库内 `tasks/<taskId>/work/`，每个文件写入后即校验；
 *   进程被 `kill -9` 后，按 taskId 续跑时对已存在文件**重新计算 sha256+大小**，
 *   通过才复用，否则重拷；
 * - 同一任务用 `tasks/<taskId>/run.lock`（O_EXCL + PID 存活性接管）保证
 *   同一时刻只有一个进程执行；
 * - 只要任务记录仍是 active，GC 就把其固定哈希视为根——即使固定版本已被
 *   历史容量淘汰；任务成功发布或被用户取消后才解除保护；
 * - 全部文件复核通过后，用一次 rename 把 work 目录原子发布为固定目标
 *   （同文件系统）；发布后、结果落盘前进程被杀时，续跑会识别已完整发布的
 *   目标并采纳原结果，重试永远返回同一份成功结果且不改动原输出；
 * - `cancel` 原子置 cancelled、删除 work 暂存；仍被其他 active 任务引用的
 *   载荷由 GC 根集合继续保留。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { acquireLock, loadMeta, resolvePaths } from './library.js';
import { resolveVersion } from './restore.js';
import { blobFilePath } from './capacity.js';
import { copyAndHash, hashFile, isPidAlive, nowIso, randomId, sleepMs, validateRelativePath } from './fs-util.js';
import { SnapshotError } from './types.js';
import type {
  RestoreCorruptFile,
  RestorePin,
  RestoreTaskRecord,
  RestoreTaskResult,
  TaskCancelReport,
} from './types.js';

const TASKS_DIRNAME = 'tasks';
const TASK_RECORD_NAME = 'task.json';
const TASK_WORK_DIRNAME = 'work';
const TASK_LOCK_NAME = 'run.lock';
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// ---------------------------------------------------------------------------
// 路径与记录读写
// ---------------------------------------------------------------------------

export function tasksDir(root: string): string {
  return join(resolvePaths(root).root, TASKS_DIRNAME);
}

export function taskDir(root: string, taskId: string): string {
  assertValidTaskId(taskId);
  return join(tasksDir(root), taskId);
}

export function taskRecordPath(root: string, taskId: string): string {
  return join(taskDir(root, taskId), TASK_RECORD_NAME);
}

export function taskWorkDir(root: string, taskId: string): string {
  return join(taskDir(root, taskId), TASK_WORK_DIRNAME);
}

export function taskRunLockPath(root: string, taskId: string): string {
  return join(taskDir(root, taskId), TASK_LOCK_NAME);
}

export function assertValidTaskId(taskId: string): void {
  if (!taskId || !TASK_ID_RE.test(taskId)) {
    throw new SnapshotError(
      'BAD_ARGS',
      `非法任务 ID: ${JSON.stringify(taskId)}；只允许 1–64 位字母、数字、点、下划线、连字符，且以字母或数字开头。`,
    );
  }
}

/** 原子写任务记录：同目录临时文件 + rename，其他进程只会看到旧记录或新记录。 */
export function writeTaskRecord(root: string, rec: RestoreTaskRecord): void {
  const dir = taskDir(root, rec.id);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `${TASK_RECORD_NAME}.tmp-${process.pid}-${randomId()}`);
  writeFileSync(tmp, JSON.stringify(rec, null, 2), 'utf8');
  renameSync(tmp, join(dir, TASK_RECORD_NAME));
}

/** 读取任务记录；不存在或损坏给出 TASK_NOT_FOUND。 */
export function loadTaskRecord(root: string, taskId: string): RestoreTaskRecord {
  const file = taskRecordPath(root, taskId);
  if (!existsSync(file)) {
    throw new SnapshotError('TASK_NOT_FOUND', `找不到恢复任务: ${taskId}（用 \`task list --root <库>\` 查看任务）`);
  }
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    throw new SnapshotError('TASK_NOT_FOUND', `无法读取任务记录 ${file}: ${(err as Error).message}`);
  }
  try {
    const rec = JSON.parse(raw) as RestoreTaskRecord;
    if (rec.format !== 1 || !rec.id || !rec.pin || !Array.isArray(rec.pin.files)) {
      throw new Error('任务记录结构不被支持');
    }
    return rec;
  } catch (err) {
    throw new SnapshotError('TASK_NOT_FOUND', `任务记录损坏 ${file}: ${(err as Error).message}`);
  }
}

/** 读取任务记录，不存在/损坏时返回 null（供 GC 扫描与取消标志检查）。 */
export function readTaskRecordOrNull(root: string, taskId: string): RestoreTaskRecord | null {
  try {
    return loadTaskRecord(root, taskId);
  } catch (err) {
    if (err instanceof SnapshotError && err.code === 'TASK_NOT_FOUND') return null;
    return null;
  }
}

/** 列出全部任务记录（按创建时间升序）；跳过没有合法 task.json 的目录。 */
export function listTaskRecords(root: string): RestoreTaskRecord[] {
  const dir = tasksDir(root);
  if (!existsSync(dir)) return [];
  const out: RestoreTaskRecord[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const rec = readTaskRecordOrNull(root, ent.name);
    if (rec) out.push(rec);
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/**
 * 所有 active 任务固定的哈希 -> 大小。GC 与容量账把它作为根集合的一部分：
 * 任务保护不依赖执行进程 PID，因此强杀后、续跑前 GC 仍会保留这些载荷。
 */
export function activeTaskBlobMap(root: string): Map<string, number> {
  const map = new Map<string, number>();
  for (const rec of listTaskRecords(root)) {
    if (rec.status !== 'active') continue;
    for (const f of rec.pin.files) {
      if (!map.has(f.hash)) map.set(f.hash, f.size);
    }
  }
  return map;
}

export function activeTaskBlobSet(root: string): Set<string> {
  return new Set(activeTaskBlobMap(root).keys());
}

/** 从磁盘重新读取任务状态，判断是否已被 `task cancel` 置为 cancelled。 */
function isTaskCancelledOnDisk(root: string, taskId: string): boolean {
  return readTaskRecordOrNull(root, taskId)?.status === 'cancelled';
}

// ---------------------------------------------------------------------------
// 创建任务：启动时从当前可见列表选定版本并固定目标
// ---------------------------------------------------------------------------

export interface CreateTaskOptions {
  /** 用户指定任务身份；缺省生成 task-<随机> */
  id?: string;
}

/**
 * 创建一个恢复任务（不执行）。
 *
 * 版本解析与任务记录落盘放在同一个元数据锁临界区内：
 * 这样与“保存淘汰 / GC”串行，不存在“版本刚解析、任务记录尚未落盘”
 * 期间载荷被 GC 误删的窗口。版本必须来自**当前可见列表**，
 * 已淘汰版本不能作为新任务的固定目标。
 */
export function createRestoreTask(
  root: string,
  selector: string,
  targetDir: string,
  options: CreateTaskOptions = {},
): RestoreTaskRecord {
  const p = resolvePaths(root);
  if (!existsSync(p.metaFile)) {
    throw new SnapshotError('NOT_INITIALIZED', `快照库尚未初始化: ${root}（请先运行 init）`);
  }
  const targetAbs = resolve(targetDir);
  if (existsSync(targetAbs)) {
    throw new SnapshotError('TARGET_EXISTS', `目标目录已存在: ${targetAbs}。任务的发布目标必须是不存在的新目录。`);
  }
  mkdirSync(dirname(targetAbs), { recursive: true });

  const taskId = options.id?.trim() || `task-${randomId()}`;
  assertValidTaskId(taskId);
  if (existsSync(taskRecordPath(root, taskId))) {
    throw new SnapshotError(
      'TASK_STATE',
      `任务 ID 已存在: ${taskId}。续跑请用 \`task resume ${taskId}\`；如需新任务请换一个 --id。`,
    );
  }

  // 在元数据锁内完成“按当前可见列表选版本 + 固化任务记录”
  const rec = acquireMetaLockAndCreate(root, taskId, selector, targetAbs);
  return rec;
}

/**
 * 复用 library.ts 的元数据锁临界区，但在回调内额外原子写任务记录。
 * 不能直接用 withMetaLock（它会固定读写 library.json），这里等价实现。
 */
function acquireMetaLockAndCreate(
  root: string,
  taskId: string,
  selector: string,
  targetAbs: string,
): RestoreTaskRecord {
  const p = resolvePaths(root);
  const lock = acquireLock(p.metaLock, { timeoutMs: 15_000, label: '元数据锁' });
  try {
    // 直接 loadMeta 以保证读到锁保护下的最新元数据
    const meta = loadMeta(root);
    const version = resolveVersion(meta.versions, selector);
    const pin: RestorePin = {
      seq: version.seq,
      id: version.id,
      message: version.message,
      createdAt: version.createdAt,
      files: version.files.map((f) => ({ ...f })),
    };
    const now = nowIso();
    const rec: RestoreTaskRecord = {
      format: 1,
      id: taskId,
      status: 'active',
      createdAt: now,
      updatedAt: now,
      pid: null,
      attempts: 0,
      pin,
      target: targetAbs,
      workDir: taskWorkDir(root, taskId),
      verifiedPaths: [],
    };
    writeTaskRecord(root, rec);
    // 锁仅用于把“按当前列表选版本 + 任务记录落盘”与保存淘汰/GC 串行化。
    return rec;
  } finally {
    lock.release();
  }
}

// ---------------------------------------------------------------------------
// 执行 / 续跑任务
// ---------------------------------------------------------------------------

export interface RunTaskOptions {
  /** 暂停毫秒（演示/测试）；与 barrier 同时给出时以 barrier 放行或到时为准 */
  holdMs?: number;
  /** 屏障文件：出现即提前结束暂停点 */
  holdBarrier?: string;
  /** 故障注入：第 N 个文件校验并持久化进度后被 SIGKILL */
  killAfterFiles?: number;
  /** 故障注入：原子发布 rename 完成后、成功结果落盘前被 SIGKILL */
  crashAfterPublish?: boolean;
  /** 获取任务执行锁的等待毫秒（并发同任务时快速失败用） */
  lockTimeoutMs?: number;
}

export function runRestoreTask(root: string, taskId: string, options: RunTaskOptions = {}): RestoreTaskResult {
  const initial = loadTaskRecord(root, taskId);

  // 已成功发布：重试直接返回原成功结果，原输出目录原样保留
  if (initial.status === 'published' && initial.result) {
    return { ...initial.result, idempotentReplay: true };
  }
  if (initial.status === 'cancelled') {
    throw new SnapshotError(
      'TASK_CANCELLED',
      `任务 ${taskId} 已被用户取消（${initial.cancelledAt ?? '时间未知'}），不能续跑；其暂存已清理、回收保护已解除。`,
      { taskId, cancelledAt: initial.cancelledAt },
    );
  }

  const lock = acquireLock(taskRunLockPath(root, taskId), {
    timeoutMs: options.lockTimeoutMs ?? 10_000,
    label: `任务 ${taskId} 执行锁`,
  });

  try {
    // 拿锁后重新加载：等待锁期间可能有别的进程刚发布/取消
    let rec = loadTaskRecord(root, taskId);
    if (rec.status === 'published' && rec.result) {
      return { ...rec.result, idempotentReplay: true };
    }
    if (rec.status === 'cancelled') {
      throw new SnapshotError('TASK_CANCELLED', `任务 ${taskId} 已被取消。`, { taskId, cancelledAt: rec.cancelledAt });
    }

    rec.pid = process.pid;
    rec.attempts += 1;
    rec.updatedAt = nowIso();
    rec.lastError = undefined;
    writeTaskRecord(root, rec);

    mkdirSync(rec.workDir, { recursive: true });

    // 暂停点：任务身份、固定版本、执行锁均已生效（可用于确定性并发/取消演示）
    waitForHold(options.holdMs, options.holdBarrier);
    if (isTaskCancelledOnDisk(root, taskId)) {
      throw cancelledError(taskId, rec.cancelledAt);
    }

    // 崩溃后“发布已完成、结果未落盘”的采纳路径：目标是唯一的发布事实来源
    if (existsSync(rec.target)) {
      const corrupt = verifyTreeAgainstManifest(rec.target, rec.pin.files);
      if (corrupt.length === 0) {
        rmSync(rec.workDir, { recursive: true, force: true });
        return finalizePublished(root, rec, { reusedFiles: 0, copiedFiles: 0 }, true);
      }
      throw new SnapshotError(
        'TARGET_EXISTS',
        `任务目标目录已存在且与固定版本 #${rec.pin.seq} 的清单不一致，拒绝覆盖: ${rec.target}`,
        { taskId, target: rec.target, corrupt },
      );
    }

    const corrupt: RestoreCorruptFile[] = [];
    const verified = new Set<string>(rec.verifiedPaths);
    let reusedFiles = 0;
    let copiedFiles = 0;

    for (let i = 0; i < rec.pin.files.length; i++) {
      // 协作式取消：每个文件边界检查取消标志（cancel 命令可在任务存活时中断）
      if (isTaskCancelledOnDisk(root, taskId)) {
        throw cancelledError(taskId, readTaskRecordOrNull(root, taskId)?.cancelledAt);
      }

      const f = rec.pin.files[i];
      validateRelativePath(f.path);
      const dest = join(rec.workDir, f.path);
      mkdirSync(dirname(dest), { recursive: true });

      let fileOk = false;

      // 1) 复用路径：已写入的文件必须重新校验 sha256 + 大小，通过才复用
      if (existsSync(dest)) {
        try {
          const actual = hashFile(dest);
          if (actual.hash === f.hash && actual.size === f.size) {
            fileOk = true;
            reusedFiles++;
          } else {
            rmSync(dest, { force: true });
          }
        } catch {
          try { rmSync(dest, { force: true }); } catch { /* ignore */ }
        }
      }

      // 2) 复制路径：从内容寻址载荷复制并当场校验
      if (!fileOk) {
        const blobFile = blobFilePath(root, f.hash);
        if (!existsSync(blobFile)) {
          corrupt.push({ path: f.path, hash: f.hash, expectedSize: f.size, reason: 'missing' });
          continue;
        }
        try {
          const actual = copyAndHash(blobFile, dest);
          if (actual.hash !== f.hash) {
            corrupt.push({
              path: f.path, hash: f.hash, expectedSize: f.size,
              actualHash: actual.hash, actualSize: actual.size, reason: 'hash-mismatch',
            });
            rmSync(dest, { force: true });
            continue;
          }
          if (actual.size !== f.size) {
            corrupt.push({
              path: f.path, hash: f.hash, expectedSize: f.size,
              actualHash: actual.hash, actualSize: actual.size, reason: 'size-mismatch',
            });
            rmSync(dest, { force: true });
            continue;
          }
          copiedFiles++;
        } catch (err) {
          corrupt.push({
            path: f.path, hash: f.hash, expectedSize: f.size, reason: 'hash-mismatch',
            actualHash: `read-error: ${(err as Error).message}`,
          });
          try { rmSync(dest, { force: true }); } catch { /* ignore */ }
          continue;
        }
      }

      verified.add(f.path);
      rec.verifiedPaths = rec.pin.files.filter((ff) => verified.has(ff.path)).map((ff) => ff.path);
      rec.updatedAt = nowIso();
      rec.lastRun = { reusedFiles, copiedFiles, at: rec.updatedAt };
      writeTaskRecord(root, rec);

      // 故障注入：模拟文件处理中途被强杀（进度已持久化，锁残留待接管）
      if (options.killAfterFiles !== undefined && i + 1 === options.killAfterFiles) {
        process.kill(process.pid, 'SIGKILL');
        throw new Error('fault injection did not terminate');
      }
    }

    // 3) 收集全部损坏条目：有任一损坏则不发布，目标保持不存在
    if (corrupt.length > 0) {
      rec.lastError = {
        code: 'CORRUPT_CONTENT',
        message: `${corrupt.length} 个文件内容损坏，任务未发布`,
        at: nowIso(),
        corrupt,
      };
      rec.updatedAt = rec.lastError.at;
      writeTaskRecord(root, rec);
      throw new SnapshotError(
        'CORRUPT_CONTENT',
        `恢复任务 ${taskId}（固定版本 #${rec.pin.seq}）中止：${corrupt.length} 个文件内容损坏，` +
          `目标目录保持未发布：${rec.target}。修复载荷后可用 \`task resume ${taskId}\` 续跑。`,
        { taskId, target: rec.target, corrupt },
      );
    }

    // 4) 发布前对 work 目录做全量复核（全部文件校验通过的单一闸口）
    const finalCorrupt = verifyTreeAgainstManifest(rec.workDir, rec.pin.files);
    if (finalCorrupt.length > 0) {
      rec.lastError = { code: 'CORRUPT_CONTENT', message: '发布前全量复核失败', at: nowIso(), corrupt: finalCorrupt };
      writeTaskRecord(root, rec);
      throw new SnapshotError(
        'CORRUPT_CONTENT',
        `任务 ${taskId} 发布前复核发现 ${finalCorrupt.length} 个问题，目标保持未发布: ${rec.target}`,
        { taskId, target: rec.target, corrupt: finalCorrupt },
      );
    }

    // 5) 一次性发布到固定新目录（同文件系统 rename 原子生效；跨设备则同级暂存复制后 rename）
    publishWorkDirectory(rec.workDir, rec.target, taskId, rec.pin.files);

    // 故障注入：发布已完成、成功结果尚未写回（模拟应答丢失/进程被杀）
    if (options.crashAfterPublish) {
      process.kill(process.pid, 'SIGKILL');
      throw new Error('fault injection did not terminate');
    }

    return finalizePublished(root, rec, { reusedFiles, copiedFiles }, false);
  } finally {
    lock.release();
  }
}

function cancelledError(taskId: string, cancelledAt?: string): SnapshotError {
  return new SnapshotError(
    'TASK_CANCELLED',
    `恢复任务 ${taskId} 已被用户取消，执行中断。`,
    { taskId, cancelledAt },
  );
}

/** 把任务记录置为 published 并固化原成功结果（之后所有重试都返回它）。 */
function finalizePublished(
  root: string,
  rec: RestoreTaskRecord,
  stats: { reusedFiles: number; copiedFiles: number },
  adoptedAfterPublishCrash: boolean,
): RestoreTaskResult {
  const publishedAt = nowIso();
  const bytes = rec.pin.files.reduce((s, f) => s + f.size, 0);
  const result: RestoreTaskResult = {
    ok: true,
    taskId: rec.id,
    seq: rec.pin.seq,
    id: rec.pin.id,
    versionMessage: rec.pin.message,
    target: rec.target,
    fileCount: rec.pin.files.length,
    bytes,
    publishedAt,
    attempts: rec.attempts,
    reusedFiles: stats.reusedFiles,
    copiedFiles: stats.copiedFiles,
    ...(adoptedAfterPublishCrash ? { adoptedAfterPublishCrash: true } : {}),
  };
  rec.status = 'published';
  rec.result = result;
  rec.publishedAt = publishedAt;
  rec.cancelledAt = undefined;
  rec.cancelReason = undefined;
  rec.lastError = undefined;
  rec.updatedAt = publishedAt;
  writeTaskRecord(root, rec);
  return result;
}

/** 暂停点：有 holdMs 时按时长；仅给 barrier 时最多等 60s，屏障出现即继续。 */
function waitForHold(holdMs?: number, barrier?: string): void {
  const hasBarrier = !!barrier;
  if (!holdMs || holdMs <= 0) {
    if (!hasBarrier) return;
  }
  const deadline = Date.now() + (holdMs && holdMs > 0 ? holdMs : 60_000);
  for (;;) {
    if (barrier && existsSync(barrier)) return;
    if (Date.now() >= deadline) return;
    sleepMs(50);
  }
}

/** 逐文件核对目录树与固定清单（存在性 + sha256 + 大小），返回全部损坏条目。 */
function verifyTreeAgainstManifest(dir: string, files: RestorePin['files']): RestoreCorruptFile[] {
  const corrupt: RestoreCorruptFile[] = [];
  for (const f of files) {
    const full = join(dir, f.path);
    if (!existsSync(full)) {
      corrupt.push({ path: f.path, hash: f.hash, expectedSize: f.size, reason: 'missing' });
      continue;
    }
    try {
      const actual = hashFile(full);
      if (actual.hash !== f.hash) {
        corrupt.push({
          path: f.path, hash: f.hash, expectedSize: f.size,
          actualHash: actual.hash, actualSize: actual.size, reason: 'hash-mismatch',
        });
      } else if (actual.size !== f.size) {
        corrupt.push({
          path: f.path, hash: f.hash, expectedSize: f.size,
          actualHash: actual.hash, actualSize: actual.size, reason: 'size-mismatch',
        });
      }
    } catch (err) {
      corrupt.push({
        path: f.path, hash: f.hash, expectedSize: f.size, reason: 'missing',
        actualHash: `read-error: ${(err as Error).message}`,
      });
    }
  }
  return corrupt;
}

/**
 * 一次性发布工作目录到目标：
 * - 同文件系统：直接 rename(work, target)，原子且要么完整出现要么不存在；
 * - 跨设备 EXDEV：在目标同级建临时目录，逐文件复制并校验后 rename，再删 work。
 */
function publishWorkDirectory(
  workDir: string,
  targetAbs: string,
  taskId: string,
  files: RestorePin['files'],
): void {
  try {
    renameSync(workDir, targetAbs);
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
  }

  mkdirSync(dirname(targetAbs), { recursive: true });
  const tmp = join(dirname(targetAbs), `.${basename(targetAbs)}.task-publish-${taskId}-${randomId()}`);
  mkdirSync(tmp, { recursive: true });
  try {
    for (const f of files) {
      const src = join(workDir, f.path);
      const dst = join(tmp, f.path);
      const actual = copyAndHash(src, dst);
      if (actual.hash !== f.hash || actual.size !== f.size) {
        throw new SnapshotError(
          'CORRUPT_CONTENT',
          `跨设备发布前复制校验失败: ${f.path}`,
          { taskId, path: f.path, expected: f.hash, actual },
        );
      }
    }
    renameSync(tmp, targetAbs);
    rmSync(workDir, { recursive: true, force: true });
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 取消
// ---------------------------------------------------------------------------

/**
 * 取消任务：原子置 cancelled（立即退出 GC 根集合）→ 删除 work 暂存 →
 * 尽力清理持有者已死的运行锁。已发布任务不可取消（输出是受保护的成功结果）。
 * 重复取消幂等。
 */
export function cancelRestoreTask(root: string, taskId: string, reason = 'user'): TaskCancelReport {
  const rec = loadTaskRecord(root, taskId);

  if (rec.status === 'published') {
    throw new SnapshotError(
      'TASK_STATE',
      `任务 ${taskId} 已恢复成功并发布到 ${rec.target}，不能取消；原输出保留。`,
      { taskId, target: rec.target, publishedAt: rec.publishedAt },
    );
  }

  const now = nowIso();
  let alreadyCancelled = false;
  if (rec.status === 'cancelled') {
    alreadyCancelled = true;
  } else {
    rec.status = 'cancelled';
    rec.cancelledAt = now;
    rec.cancelReason = reason;
    rec.updatedAt = now;
    rec.lastError = undefined;
    writeTaskRecord(root, rec);
  }

  // 清理任务暂存（work 内全部已写文件）
  const work = rec.workDir;
  let removedWorkFiles = 0;
  let removedWorkBytes = 0;
  if (existsSync(work)) {
    removedWorkBytes = dirBytes(work);
    removedWorkFiles = countFilesIn(work);
    rmSync(work, { recursive: true, force: true });
  }

  // 死运行锁顺手清理；活进程持有的锁保留（其 release 凭 token 只删自己的锁）
  removeStaleRunLock(root, taskId);

  return {
    ok: true,
    taskId,
    status: 'cancelled',
    cancelledAt: rec.cancelledAt ?? now,
    alreadyCancelled,
    removedWorkFiles,
    removedWorkBytes,
  };
}

function removeStaleRunLock(root: string, taskId: string): void {
  const lockFile = taskRunLockPath(root, taskId);
  if (!existsSync(lockFile)) return;
  try {
    const content = JSON.parse(readFileSync(lockFile, 'utf8')) as { pid?: number };
    if (typeof content.pid === 'number' && isPidAlive(content.pid)) return;
  } catch {
    /* 半截锁：可删 */
  }
  try { rmSync(lockFile, { force: true }); } catch { /* ignore */ }
}

function countFilesIn(dir: string): number {
  let n = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let ents: import('node:fs').Dirent[];
    try { ents = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const full = join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) n++;
    }
  }
  return n;
}

function dirBytes(dir: string): number {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let ents: import('node:fs').Dirent[];
    try { ents = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const full = join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        try { total += statSync(full).size; } catch { /* ignore */ }
      }
    }
  }
  return total;
}
