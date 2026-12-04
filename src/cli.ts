#!/usr/bin/env node
/**
 * 动画工作室本地快照库 CLI。
 *
 * 用法见 README.md / `node src/cli.ts help`。
 * 所有命令都可在不同进程中调用，通过库目录中的原子元数据与锁协作。
 */
import { resolve } from 'node:path';
import {
  initLibrary,
  loadMeta,
  cleanMetaTempFiles,
  withMetaLock,
} from './core/library.js';
import { runSave } from './core/save.js';
import { runRestore } from './core/restore.js';
import { runGc } from './core/gc.js';
import { runCheck } from './core/check.js';
import {
  cancelRestoreTask,
  createRestoreTask,
  listTaskRecords,
  loadTaskRecord,
  runRestoreTask,
  activeTaskBlobMap,
} from './core/tasks.js';
import { accounting, historyDedupBytes } from './core/capacity.js';
import { describeLeases } from './core/leases.js';
import { formatBytes, isPidAlive, parseSize } from './core/fs-util.js';
import { SnapshotError } from './core/types.js';
import type { FaultMode, GcReport, RestoreTaskResult, SaveReport } from './core/types.js';
import type { RunTaskOptions } from './core/tasks.js';

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Map<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  'root', 'r', 'message', 'm', 'history-capacity', 'ingest-peak',
  'hold-ms', 'hold-barrier', 'fault',
  // 可续跑恢复任务
  'id', 'i', 'kill-after-files', 'lock-timeout-ms',
]);
const BOOL_FLAGS = new Set(['json', 'dry-run', 'help', 'h', 'force', 'crash-after-publish']);
const FLAG_ALIAS: Record<string, string> = { r: 'root', m: 'message', h: 'help', i: 'id' };

function parseArgs(argv: string[]): ParsedArgs {
  const [commandRaw, ...rest] = argv;
  const command = commandRaw ?? 'help';
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const rawName = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      const name = FLAG_ALIAS[rawName] ?? rawName;
      if (eq >= 0) {
        flags.set(name, token.slice(eq + 1));
      } else if (VALUE_FLAGS.has(rawName) || VALUE_FLAGS.has(name)) {
        const next = rest[++i];
        if (next === undefined || next.startsWith('--')) {
          throw new SnapshotError('BAD_ARGS', `标志 --${rawName} 需要一个值`);
        }
        flags.set(name, next);
      } else if (BOOL_FLAGS.has(rawName) || BOOL_FLAGS.has(name)) {
        flags.set(name, true);
      } else {
        throw new SnapshotError('BAD_ARGS', `未知标志: --${rawName}`);
      }
    } else if (token.startsWith('-') && token.length > 1) {
      const short = token.slice(1);
      const name = FLAG_ALIAS[short] ?? short;
      if (VALUE_FLAGS.has(short) || VALUE_FLAGS.has(name)) {
        const next = rest[++i];
        if (next === undefined) throw new SnapshotError('BAD_ARGS', `标志 -${short} 需要一个值`);
        flags.set(name, next);
      } else if (BOOL_FLAGS.has(short) || BOOL_FLAGS.has(name)) {
        flags.set(name, true);
      } else {
        throw new SnapshotError('BAD_ARGS', `未知标志: -${short}`);
      }
    } else {
      positionals.push(token);
    }
  }
  return { command, positionals, flags };
}

function flagString(flags: Map<string, string | boolean>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

function flagBool(flags: Map<string, string | boolean>, name: string): boolean {
  return flags.get(name) === true;
}

function resolveRoot(args: ParsedArgs): string {
  const explicit = flagString(args.flags, 'root') ?? process.env.SNAPSHOT_LIBRARY;
  const root = explicit ?? (args.command === 'init' ? args.positionals[0] : undefined) ?? './snapshot-library';
  return resolve(root);
}

// ---------------------------------------------------------------------------
// 输出辅助
// ---------------------------------------------------------------------------

function emitJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printError(err: unknown, asJson: boolean): number {
  if (err instanceof SnapshotError) {
    if (asJson) {
      emitJson({ ok: false, code: err.code, message: err.message, details: err.details ?? null });
    } else {
      process.stderr.write(`\n✗ [${err.code}] ${err.message}\n`);
      if (err.code === 'CORRUPT_CONTENT' && err.details && typeof err.details === 'object') {
        const d = err.details as { target?: string; corrupt?: Array<{ path: string; reason: string; hash?: string; expectedHash?: string; actualHash?: string; expectedSize: number; actualSize?: number }> };
        if (d.target) process.stderr.write(`  未发布目标: ${d.target}\n`);
        for (const c of d.corrupt ?? []) {
          const expectedHash = c.expectedHash ?? c.hash ?? '?';
          process.stderr.write(`  - ${c.path} [${c.reason}] 期望 ${expectedHash.slice(0, 12)}… / ${c.expectedSize} B`);
          if (c.actualHash) process.stderr.write(`，实际 ${String(c.actualHash).slice(0, 12)}… / ${c.actualSize ?? '?'} B`);
          process.stderr.write('\n');
        }
        process.stderr.write('  其他完好版本/任务仍可恢复；修复载荷后可续跑任务。\n');
      }
    }
    return exitCodeFor(err.code);
  }
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  if (asJson) emitJson({ ok: false, code: 'INTERNAL', message });
  else process.stderr.write(`\n✗ 内部错误: ${message}\n`);
  return 1;
}

function exitCodeFor(code: SnapshotError['code']): number {
  switch (code) {
    case 'PEAK_EXCEEDED':
    case 'HISTORY_EXCEEDED':
      return 2;
    case 'CORRUPT_CONTENT':
      return 3;
    case 'VERSION_NOT_FOUND':
    case 'TARGET_EXISTS':
    case 'BAD_ARGS':
    case 'BAD_PATH':
    case 'BAD_SOURCE':
      return 4;
    case 'NOT_INITIALIZED':
      return 5;
    case 'LOCK_TIMEOUT':
      return 6;
    case 'CONFIG_INVALID':
      return 7;
    case 'TASK_CANCELLED':
      return 8;
    case 'TASK_NOT_FOUND':
    case 'TASK_STATE':
      return 4;
    default:
      return 1;
  }
}

function printSaveHuman(r: SaveReport): void {
  process.stdout.write(
    [
      `\n✔ 已提交版本 #${r.seq}（${r.id}）`,
      `  说明: ${r.message}`,
      `  时间: ${r.createdAt}`,
      `  文件: ${r.fileCount} 个，源字节合计 ${formatBytes(r.logicalBytes)}`,
      `  载荷: 新增 ${r.newBlobs} 份，复用 ${r.reusedBlobs} 份，修复损坏 ${r.repairedBlobs} 份`,
      `  历史容量: 去重占用 ${formatBytes(r.dedupBytesAfter)} / ${formatBytes(r.historyCapacity)}`,
      `  入库峰值: 内容区当前 ${formatBytes(r.contentBytesAfter)} / ${formatBytes(r.ingestPeak)}`,
    ].join('\n') + '\n',
  );
  if (r.evicted.length) {
    process.stdout.write(`  本次按历史容量从最旧版本淘汰 ${r.evicted.length} 个版本:\n`);
    for (const e of r.evicted) process.stdout.write(`    - #${e.seq} ${e.message}（${e.id}）\n`);
  } else {
    process.stdout.write('  本次无需淘汰历史版本。\n');
  }
}

function printGcHuman(r: GcReport): void {
  const mode = r.dryRun ? '（预演，未删除）' : '（已回收）';
  process.stdout.write(
    [
      `\n🧹 垃圾回收 ${mode}`,
      `  清理失效租约: ${r.reapedDeadLeases} 个`,
      `  回收载荷: ${r.removedBlobs} 个文件 / ${formatBytes(r.removedBlobBytes)}`,
      `  回收暂存: ${r.removedStagingItems} 项 / ${formatBytes(r.removedStagingBytes)}`,
      `  保留根载荷（可见版本 + 活跃租约）: ${r.keptRootedBlobs} 个文件`,
      '',
    ].join('\n'),
  );
}

// ---------------------------------------------------------------------------
// 各命令
// ---------------------------------------------------------------------------

const HELP = `
动画工作室本地快照库（TypeScript + Node.js，零运行时依赖）

用法:
  npm run cli -- <命令> [参数] [选项]            # 或 npx tsx src/cli.ts ...

通用选项:
  -r, --root <目录>   库目录（也可用环境变量 SNAPSHOT_LIBRARY）
      --json          以 JSON 输出（便于脚本/验证）

命令:
  init [root] [--history-capacity <字节|大小>] [--ingest-peak <字节|大小>]
      初始化快照库。容量示例: 500000、20KB、5MiB（K/M/G 按 1024 进制）
  save <源目录> [-m <说明>] [--fault <crash-mid-stage|crash-before-commit>] [--json]
      把源目录中的普通文件按相对路径保存为一个新版本；相同内容跨路径/跨版本共享一份载荷
  list | ls [--json]
      列出当前可见的已提交版本（已被历史容量淘汰的版本不在其中）
  restore <版本> <新目标目录> [--hold-ms <毫秒>] [--hold-barrier <文件>] [--json]
      按原相对路径与字节把指定版本恢复到新目录；版本可用 latest、序号(如 1 或 v1)或 ID 前缀
  task start <版本> <新目标目录> [--id <任务ID>] [故障/暂停选项] [--json]
      大版本可续跑恢复：启动时从当前可见列表选定版本并固定版本清单与目标；
      任务身份为 --id 或自动生成的 task-<随机>；进程被 kill -9 后用 task resume 续跑，
      已写入且重新校验通过的文件直接复用；同一任务同时只允许一个进程执行
  task resume <任务ID> [故障/暂停选项] [--json]
      按任务身份续跑（或重放已发布任务的原成功结果，输出保持不变）
  task cancel <任务ID> [--json]
      取消任务：清理 tasks/<id>/work 暂存并解除该任务的 GC 保护；
      仍被其他 active 任务引用的载荷继续保留；已发布任务不可取消
  task list [--json]
      列出全部恢复任务（状态/固定版本/进度/PID 存活）
  task show <任务ID> [--json]
      查看任务完整记录与成功结果
  gc [--dry-run] [--json]
      回收不再被可见版本、活跃租约或 active 恢复任务使用的载荷与残留暂存
  leases [--json]
      查看当前跨进程租约（暂停的恢复、进行中的保存）
  stats [--json]
      查看两套容量账与内容区构成
  check [--json]
      校验全部载荷与可见引用的 sha256/大小完整性
  config [--history-capacity <大小>] [--ingest-peak <大小>]
      查看或修改容量配置（只影响后续保存的淘汰与峰值判定）
  help
      显示本帮助

容量语义:
  历史容量 = 所有可见版本去重内容字节；超限时从最旧版本起淘汰最少的版本。
  入库峰值 = 保存全程库内容区（正式载荷 + 落盘暂存 + 已淘汰未回收载荷）的物理字节上限，
            每份副本按原始字节计；源目录、恢复输出、元数据不计。

恢复任务（task）语义:
  任务记录在 tasks/<id>/task.json（原子发布），工作文件在 tasks/<id>/work/；
  active 任务固定的载荷即使版本已淘汰也受 GC 保护，直到发布成功或被 cancel；
  发布为同文件系统内一次 rename 到固定新目录；发布后重试返回原结果且不改动原输出；
  退出码 8 = 任务被取消/中断；退出码 6 = 同任务已有存活进程执行（单进程互斥）。
`;

function cmdInit(args: ParsedArgs): number {
  const root = resolveRoot(args);
  let hc: number | undefined;
  let ip: number | undefined;
  try {
    const h = flagString(args.flags, 'history-capacity');
    const p = flagString(args.flags, 'ingest-peak');
    if (h !== undefined) hc = parseSize(h);
    if (p !== undefined) ip = parseSize(p);
  } catch (err) {
    throw new SnapshotError('CONFIG_INVALID', (err as Error).message);
  }
  if (hc !== undefined && hc < 0) throw new SnapshotError('CONFIG_INVALID', 'history-capacity 不能为负');
  if (ip !== undefined && ip < 0) throw new SnapshotError('CONFIG_INVALID', 'ingest-peak 不能为负');
  const meta = initLibrary(root, { historyCapacity: hc, ingestPeak: ip });
  cleanMetaTempFiles(root);
  if (flagBool(args.flags, 'json')) {
    emitJson({ ok: true, root, config: meta.config, createdAt: meta.createdAt });
  } else {
    process.stdout.write(
      `\n✔ 快照库已就绪: ${root}\n  历史容量 historyCapacity = ${formatBytes(meta.config.historyCapacity)}（${meta.config.historyCapacity} B）\n` +
        `  入库峰值 ingestPeak     = ${formatBytes(meta.config.ingestPeak)}（${meta.config.ingestPeak} B）\n`,
    );
  }
  return 0;
}

function cmdSave(args: ParsedArgs, asJson: boolean): number {
  const root = resolveRoot(args);
  const source = args.positionals[0];
  if (!source) throw new SnapshotError('BAD_ARGS', 'save 需要源目录参数: save <源目录>');
  const fault = (flagString(args.flags, 'fault') ?? 'none') as FaultMode;
  if (!['none', 'crash-mid-stage', 'crash-before-commit'].includes(fault)) {
    throw new SnapshotError('BAD_ARGS', `非法 --fault 值: ${fault}`);
  }
  const report = runSave(root, resolve(source), {
    message: flagString(args.flags, 'message'),
    fault,
  });
  if (asJson) emitJson(report);
  else printSaveHuman(report);
  return 0;
}

function cmdList(args: ParsedArgs, asJson: boolean): number {
  const root = resolveRoot(args);
  const meta = loadMeta(root);
  if (asJson) {
    emitJson({
      ok: true,
      root,
      config: meta.config,
      historyUsedBytes: historyDedupBytes(meta),
      versions: meta.versions.map((v) => ({
        seq: v.seq,
        id: v.id,
        message: v.message,
        createdAt: v.createdAt,
        fileCount: v.files.length,
        bytes: v.files.reduce((s, f) => s + f.size, 0),
      })),
      evictions: meta.evictions,
    });
    return 0;
  }
  process.stdout.write(`\n已提交版本（库: ${root}）\n`);
  process.stdout.write(
    `历史容量 ${formatBytes(meta.config.historyCapacity)}，可见版本去重占用 ${formatBytes(historyDedupBytes(meta))}；` +
      `入库峰值 ${formatBytes(meta.config.ingestPeak)}\n`,
  );
  if (meta.versions.length === 0) {
    process.stdout.write('（尚无版本，使用 `save <源目录>` 保存第一个快照）\n');
    return 0;
  }
  for (const v of meta.versions) {
    const bytes = v.files.reduce((s, f) => s + f.size, 0);
    const time = v.createdAt.replace('T', ' ').slice(0, 19);
    process.stdout.write(`  #${String(v.seq).padStart(3, '0')}  ${time}  ${v.message}  [${v.files.length} 文件 / ${formatBytes(bytes)}]  ${v.id}\n`);
  }
  if (meta.evictions.length > 0) {
    process.stdout.write(`\n已淘汰 ${meta.evictions.length} 个旧版本（载荷可能仍在盘上，由 gc 回收）:\n`);
    for (const e of meta.evictions.slice(-5)) {
      process.stdout.write(`  - #${e.seq} ${e.message} @ ${e.evictedAt.replace('T', ' ').slice(0, 19)}\n`);
    }
    if (meta.evictions.length > 5) process.stdout.write(`  … 其余 ${meta.evictions.length - 5} 条见 library.json\n`);
  }
  return 0;
}

function cmdRestore(args: ParsedArgs, asJson: boolean): number {
  const root = resolveRoot(args);
  const selector = args.positionals[0];
  const target = args.positionals[1];
  if (!selector || !target) throw new SnapshotError('BAD_ARGS', 'restore 需要两个参数: restore <版本> <新目标目录>');
  const holdMsRaw = flagString(args.flags, 'hold-ms');
  const holdMs = holdMsRaw !== undefined ? Number(holdMsRaw) : undefined;
  if (holdMs !== undefined && (!Number.isFinite(holdMs) || holdMs < 0)) {
    throw new SnapshotError('BAD_ARGS', `--hold-ms 必须是非负毫秒数: ${holdMsRaw}`);
  }
  const report = runRestore(root, selector, target, {
    holdMs,
    holdBarrier: flagString(args.flags, 'hold-barrier'),
  });
  if (asJson) emitJson(report);
  else {
    process.stdout.write(
      `\n✔ 已恢复版本 #${report.seq}（${report.message}）\n` +
        `  目标目录: ${report.target}\n` +
        `  文件 ${report.fileCount} 个，共 ${formatBytes(report.bytes)}，路径与字节与原版本一致。\n`,
    );
  }
  return 0;
}

// ---------------------------------------------------------------------------
// 可续跑恢复任务（task 命令组）
// ---------------------------------------------------------------------------

function parseTaskRunOptions(args: ParsedArgs): RunTaskOptions {
  const holdMsRaw = flagString(args.flags, 'hold-ms');
  const holdMs = holdMsRaw !== undefined ? Number(holdMsRaw) : undefined;
  if (holdMs !== undefined && (!Number.isFinite(holdMs) || holdMs < 0)) {
    throw new SnapshotError('BAD_ARGS', `--hold-ms 必须是非负毫秒数: ${holdMsRaw}`);
  }
  let killAfterFiles: number | undefined;
  const killRaw = flagString(args.flags, 'kill-after-files');
  if (killRaw !== undefined) {
    killAfterFiles = Number(killRaw);
    if (!Number.isInteger(killAfterFiles) || killAfterFiles <= 0) {
      throw new SnapshotError('BAD_ARGS', `--kill-after-files 必须是正整数: ${killRaw}`);
    }
  }
  let lockTimeoutMs: number | undefined;
  const lockRaw = flagString(args.flags, 'lock-timeout-ms');
  if (lockRaw !== undefined) {
    lockTimeoutMs = Number(lockRaw);
    if (!Number.isFinite(lockTimeoutMs) || lockTimeoutMs < 0) {
      throw new SnapshotError('BAD_ARGS', `--lock-timeout-ms 必须是非负毫秒数: ${lockRaw}`);
    }
  }
  return {
    holdMs,
    holdBarrier: flagString(args.flags, 'hold-barrier'),
    killAfterFiles,
    crashAfterPublish: flagBool(args.flags, 'crash-after-publish'),
    lockTimeoutMs,
  };
}

function printTaskResultHuman(r: RestoreTaskResult): void {
  const lines = [
    `\n✔ 恢复任务 ${r.taskId} 已发布`,
    `  固定版本: #${r.seq}（${r.id}）${r.versionMessage ? ` ${r.versionMessage}` : ''}`,
    `  目标目录: ${r.target}`,
    `  文件 ${r.fileCount} 个，共 ${formatBytes(r.bytes)}，相对路径与字节与固定版本一致。`,
    `  累计执行 ${r.attempts} 次；本次复用重新校验通过的文件 ${r.reusedFiles} 个、新复制 ${r.copiedFiles} 个。`,
  ];
  if (r.adoptedAfterPublishCrash) {
    lines.push('  检测到发布已完成但结果曾丢失（进程在发布后被杀）：已采纳原发布结果。');
  }
  if (r.idempotentReplay) {
    lines.push('  该任务此前已发布：重试返回原成功结果，原输出目录与字节保持不变。');
  }
  process.stdout.write(lines.join('\n') + '\n');
}

function taskListItem(rec: import('./core/types.js').RestoreTaskRecord): Record<string, unknown> {
  return {
    id: rec.id,
    status: rec.status,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    pid: rec.pid,
    pidAlive: rec.pid !== null && isPidAlive(rec.pid),
    attempts: rec.attempts,
    seq: rec.pin.seq,
    versionId: rec.pin.id,
    versionMessage: rec.pin.message,
    target: rec.target,
    fileCount: rec.pin.files.length,
    verifiedCount: rec.verifiedPaths.length,
    cancelledAt: rec.cancelledAt ?? null,
    publishedAt: rec.publishedAt ?? null,
    result: rec.result ? { ...rec.result } : null,
    lastError: rec.lastError
      ? { code: rec.lastError.code, message: rec.lastError.message, at: rec.lastError.at }
      : null,
  };
}

function cmdTask(args: ParsedArgs, asJson: boolean): number {
  const root = resolveRoot(args);
  const sub = args.positionals[0] ?? 'list';
  const rest = args.positionals.slice(1);

  switch (sub) {
    case 'start': {
      const selector = rest[0];
      const target = rest[1];
      if (!selector || !target) {
        throw new SnapshotError('BAD_ARGS', 'task start 需要两个参数: task start <版本> <新目标目录> [--id <任务ID>]');
      }
      const rec = createRestoreTask(root, selector, target, { id: flagString(args.flags, 'id') });
      const result = runRestoreTask(root, rec.id, parseTaskRunOptions(args));
      if (asJson) emitJson(result);
      else printTaskResultHuman(result);
      return 0;
    }
    case 'resume':
    case 'retry': {
      const taskId = rest[0];
      if (!taskId) throw new SnapshotError('BAD_ARGS', 'task resume 需要任务 ID: task resume <任务ID>');
      const result = runRestoreTask(root, taskId, parseTaskRunOptions(args));
      if (asJson) emitJson(result);
      else printTaskResultHuman(result);
      return 0;
    }
    case 'cancel':
    case 'abort': {
      const taskId = rest[0];
      if (!taskId) throw new SnapshotError('BAD_ARGS', 'task cancel 需要任务 ID: task cancel <任务ID>');
      const report = cancelRestoreTask(root, taskId);
      if (asJson) emitJson(report);
      else {
        process.stdout.write(
          `\n🛑 任务 ${report.taskId} 已取消${report.alreadyCancelled ? '（此前已取消，本次为幂等确认）' : ''}\n` +
            `  取消时间: ${report.cancelledAt}\n` +
            `  已清理任务暂存: ${report.removedWorkFiles} 个文件 / ${formatBytes(report.removedWorkBytes)}\n` +
            `  该任务的回收保护已解除；仍被其他 active 任务引用的载荷继续保留。\n`,
        );
      }
      return 0;
    }
    case 'list':
    case 'ls': {
      const recs = listTaskRecords(root);
      if (asJson) {
        emitJson({ ok: true, root, tasks: recs.map(taskListItem) });
        return 0;
      }
      process.stdout.write(`\n恢复任务（库: ${root}）\n`);
      if (recs.length === 0) {
        process.stdout.write('  （无任务；用 `task start <版本> <新目录>` 发起可续跑大版本恢复）\n');
        return 0;
      }
      for (const rec of recs) {
        const state =
          rec.status === 'active'
            ? `进行中/待续跑（pid=${rec.pid ?? '-'}${rec.pid !== null && isPidAlive(rec.pid) ? ' 存活' : ' 进程已死，可 task resume'}）`
            : rec.status === 'published'
              ? `已发布 @ ${(rec.publishedAt ?? '').replace('T', ' ').slice(0, 19)}`
              : `已取消 @ ${(rec.cancelledAt ?? '').replace('T', ' ').slice(0, 19)}`;
        process.stdout.write(
          `  - ${rec.id} [${rec.status}] 固定 #${rec.pin.seq} ${rec.pin.message} → ${rec.target}\n` +
            `    ${state}；校验进度 ${rec.verifiedPaths.length}/${rec.pin.files.length}；累计执行 ${rec.attempts} 次；` +
            `更新于 ${rec.updatedAt.replace('T', ' ').slice(0, 19)}\n`,
        );
      }
      return 0;
    }
    case 'show': {
      const taskId = rest[0];
      if (!taskId) throw new SnapshotError('BAD_ARGS', 'task show 需要任务 ID: task show <任务ID>');
      const rec = loadTaskRecord(root, taskId);
      if (asJson) emitJson({ ok: true, task: rec });
      else process.stdout.write(`\n任务 ${rec.id}（${rec.status}）\n${JSON.stringify(taskListItem(rec), null, 2)}\n`);
      return 0;
    }
    default:
      throw new SnapshotError('BAD_ARGS', `未知 task 子命令: ${sub}（可用: start / resume / cancel / list / show）`);
  }
}

function cmdGc(args: ParsedArgs, asJson: boolean): number {
  const root = resolveRoot(args);
  const report = runGc(root, { dryRun: flagBool(args.flags, 'dry-run') });
  if (asJson) emitJson(report);
  else printGcHuman(report);
  return 0;
}

function cmdLeases(args: ParsedArgs, asJson: boolean): number {
  const root = resolveRoot(args);
  const meta = loadMeta(root);
  const leases = describeLeases(meta);
  if (asJson) {
    emitJson({ ok: true, leases });
    return 0;
  }
  process.stdout.write(`\n活跃租约（库: ${root}）\n`);
  if (leases.length === 0) {
    process.stdout.write('  （无；没有进行中的保存或恢复）\n');
    return 0;
  }
  for (const l of leases) {
    const state = l.pidAlive ? '运行中' : '进程已死（下次 gc/打开时回收）';
    process.stdout.write(
      `  - ${l.id} [${l.kind}] pid=${l.pid} ${state} 载荷 ${l.blobCount} 份` +
        (l.versionSeq !== undefined ? ` 固定版本 #${l.versionSeq} ${l.versionMessage ?? ''}` : '') +
        (l.saveId ? ` 暂存 ${l.saveId}` : '') +
        `\n    创建于 ${l.createdAt}\n`,
    );
  }
  return 0;
}

function cmdStats(args: ParsedArgs, asJson: boolean): number {
  const root = resolveRoot(args);
  const meta = loadMeta(root);
  const taskPins = activeTaskBlobMap(root);
  const a = accounting(root, meta, taskPins);
  if (asJson) {
    emitJson({ ok: true, root, versions: meta.versions.length, evicted: meta.evictions.length, leases: meta.leases.length, activeTasks: listTaskRecords(root).filter((t) => t.status === 'active').length, accounting: a });
    return 0;
  }
  const pct = (used: number, cap: number) => (cap > 0 ? `${((used / cap) * 100).toFixed(1)}%` : 'n/a');
  process.stdout.write(`\n📊 库容量账（${root}）\n`);
  process.stdout.write(`  可见版本: ${meta.versions.length} 个；累计淘汰记录: ${meta.evictions.length} 条；活跃租约: ${meta.leases.length}；active 恢复任务: ${listTaskRecords(root).filter((t) => t.status === 'active').length}\n`);
  process.stdout.write(`  历史容量: ${formatBytes(a.historyUsed)} / ${formatBytes(a.historyCapacity)}（${pct(a.historyUsed, a.historyCapacity)}，剩余 ${formatBytes(a.historyRemaining)}）\n`);
  process.stdout.write(`  入库峰值: 内容区 ${formatBytes(a.contentTotal)} / ${formatBytes(a.ingestPeak)}（${pct(a.contentTotal, a.ingestPeak)}，剩余 ${formatBytes(a.peakRemaining)}）\n`);
  process.stdout.write(
    `    ├ 正式载荷 ${a.blobFileCount} 份 / ${formatBytes(a.blobBytesOnDisk)}` +
      `（可见版本引用 ${formatBytes(a.liveBlobBytes)}；租约固定 ${formatBytes(a.leasePinnedBytes)}；` +
      `任务固定 ${formatBytes(a.taskPinnedBytes)} / ${a.taskPinnedBlobCount} 份；可回收垃圾 ${formatBytes(a.garbageBytes)} / ${a.garbageBlobCount} 份）\n`,
  );
  process.stdout.write(`    └ 落盘暂存 ${a.stagingFileCount} 个 / ${formatBytes(a.stagingBytes)}（计入入库峰值）\n`);
  if (meta.lastGcAt) process.stdout.write(`  上次 GC: ${meta.lastGcAt.replace('T', ' ').slice(0, 19)}\n`);
  return 0;
}

function cmdCheck(args: ParsedArgs, asJson: boolean): number {
  const root = resolveRoot(args);
  const report = runCheck(root);
  if (asJson) emitJson(report);
  else {
    process.stdout.write(`\n🔍 完整性校验（${root}）\n  校验载荷文件 ${report.blobFilesChecked} 个，可见引用 ${report.referencedFilesChecked} 条。\n`);
    if (report.ok) process.stdout.write('  ✔ 全部载荷哈希与引用完整。\n');
    else {
      process.stdout.write(`  ✗ 发现 ${report.corrupt.length} 个问题:\n`);
      for (const c of report.corrupt) process.stdout.write(`    - [${c.kind}] ${c.location} ${c.detail}\n`);
    }
  }
  return report.ok ? 0 : 3;
}

function cmdConfig(args: ParsedArgs, asJson: boolean): number {
  const root = resolveRoot(args);
  const h = flagString(args.flags, 'history-capacity');
  const p = flagString(args.flags, 'ingest-peak');
  if (h === undefined && p === undefined) {
    const meta = loadMeta(root);
    if (asJson) emitJson({ ok: true, root, config: meta.config });
    else process.stdout.write(`\n配置（${root}）\n  historyCapacity = ${meta.config.historyCapacity} B（${formatBytes(meta.config.historyCapacity)}）\n  ingestPeak     = ${meta.config.ingestPeak} B（${formatBytes(meta.config.ingestPeak)}）\n`);
    return 0;
  }
  const meta = withMetaLock(root, (m) => {
    if (h !== undefined) {
      try { m.config.historyCapacity = parseSize(h); } catch (e) { throw new SnapshotError('CONFIG_INVALID', (e as Error).message); }
    }
    if (p !== undefined) {
      try { m.config.ingestPeak = parseSize(p); } catch (e) { throw new SnapshotError('CONFIG_INVALID', (e as Error).message); }
    }
    return m.config;
  });
  if (asJson) emitJson({ ok: true, root, config: meta });
  else process.stdout.write(`\n✔ 配置已更新: historyCapacity=${formatBytes(meta.historyCapacity)}，ingestPeak=${formatBytes(meta.ingestPeak)}\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

function main(argv: string[]): number {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    return printError(err, false);
  }
  const asJson = flagBool(args.flags, 'json');

  if (args.command === 'help' || args.command === '--help' || args.command === '-h' || flagBool(args.flags, 'help')) {
    process.stdout.write(HELP);
    return 0;
  }

  try {
    switch (args.command) {
      case 'init':
        return cmdInit(args);
      case 'save':
        return cmdSave(args, asJson);
      case 'list':
      case 'ls':
        return cmdList(args, asJson);
      case 'restore':
        return cmdRestore(args, asJson);
      case 'task':
      case 'tasks':
        return cmdTask(args, asJson);
      case 'gc':
        return cmdGc(args, asJson);
      case 'leases':
        return cmdLeases(args, asJson);
      case 'stats':
        return cmdStats(args, asJson);
      case 'check':
        return cmdCheck(args, asJson);
      case 'config':
        return cmdConfig(args, asJson);
      default:
        process.stderr.write(`未知命令: ${args.command}\n运行 ` + `npx tsx src/cli.ts help 查看用法。\n`);
        return 4;
    }
  } catch (err) {
    return printError(err, asJson);
  }
}

const code = main(process.argv.slice(2));
process.exit(code);
