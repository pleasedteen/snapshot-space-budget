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
  runBackupInit,
  runBackupSync,
  runBackupStatus,
  runBackupRecover,
} from './core/backup.js';
import { accounting, historyDedupBytes } from './core/capacity.js';
import { describeLeases } from './core/leases.js';
import { formatBytes, parseSize } from './core/fs-util.js';
import { SnapshotError } from './core/types.js';
import type {
  BackupInitReport,
  BackupRecoverReport,
  BackupStatusReport,
  BackupSyncReport,
  FaultMode,
  GcReport,
  SaveReport,
} from './core/types.js';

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
  'hold-ms', 'hold-barrier', 'fault', 'at-seq',
]);
const BOOL_FLAGS = new Set(['json', 'dry-run', 'help', 'h', 'force', 'archived']);
const FLAG_ALIAS: Record<string, string> = { r: 'root', m: 'message', h: 'help' };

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
        const d = err.details as { target?: string; corrupt?: Array<{ path: string; reason: string; expectedHash: string; actualHash?: string; expectedSize: number; actualSize?: number }> };
        if (d.target) process.stderr.write(`  未发布目标: ${d.target}\n`);
        for (const c of d.corrupt ?? []) {
          process.stderr.write(`  - ${c.path} [${c.reason}] 期望 ${c.expectedHash.slice(0, 12)}… / ${c.expectedSize} B`);
          if (c.actualHash) process.stderr.write(`，实际 ${c.actualHash.slice(0, 12)}… / ${c.actualSize ?? '?'} B`);
          process.stderr.write('\n');
        }
        process.stderr.write('  其他完好版本仍可恢复。\n');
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
    case 'BACKUP_OFFLINE':
    case 'BACKUP_MISMATCH':
    case 'BACKUP_CORRUPT':
    case 'BACKUP_NOT_CONFIGURED':
      return 8;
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
  restore <版本> <新目标目录> [--hold-ms <毫秒>] [--hold-barrier <文件>] [--archived] [--json]
      按原相对路径与字节把指定版本恢复到新目录；版本可用 latest、序号(如 1 或 v1)或 ID 前缀；
      --archived 仅用于灾备恢复库，从归档清单取回已淘汰但素材仍在的版本
  gc [--dry-run] [--json]
      回收不再被可见版本或进行中保存/恢复租约使用的载荷与残留暂存
  leases [--json]
      查看当前跨进程租约（暂停的恢复、进行中的保存）
  stats [--json]
      查看两套容量账与内容区构成
  check [--json]
      校验全部载荷与可见引用的 sha256/大小完整性
  config [--history-capacity <大小>] [--ingest-peak <大小>]
      查看或修改容量配置（只影响后续保存的淘汰与峰值判定）
  backup init <备份盘目录>
      班前灾备：把当前全部载荷与版本基线复制到（可离线的）备份盘，并在主库登记
  backup sync [--fault torn-journal]
      接回备份盘后把本班积压的完整保存按序只追加到盘尾；盘离线时安全空转
  backup status
      查看备份盘在线状态、待发箱积压数、盘上完整保存点与载荷体量
  backup recover <备份盘目录> <新库目录> [--at-seq <序号>]
      原库丢失后从备份盘重建；默认恢复到最后一次完整保存，可指定本班任一次保存点
  help
      显示本帮助

离线灾备语义:
  备份盘 = 内容寻址载荷（只增不删）+ 只追加帧日志（基线帧 + 完整保存帧）。
  每次保存先在主库 outbox 落待发记录再提交元数据；盘离线时保存/GC 照常，
  未送走的载荷被 GC 视为根保留；sync 只复制新增量并在盘尾追加，
  接收中断留下的半次保存会在下次 sync 时截断，恢复默认回到上一次完整保存。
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
    archived: flagBool(args.flags, 'archived'),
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
  const a = accounting(root, meta);
  if (asJson) {
    emitJson({ ok: true, root, versions: meta.versions.length, evicted: meta.evictions.length, leases: meta.leases.length, accounting: a });
    return 0;
  }
  const pct = (used: number, cap: number) => (cap > 0 ? `${((used / cap) * 100).toFixed(1)}%` : 'n/a');
  process.stdout.write(`\n📊 库容量账（${root}）\n`);
  process.stdout.write(`  可见版本: ${meta.versions.length} 个；累计淘汰记录: ${meta.evictions.length} 条；活跃租约: ${meta.leases.length}\n`);
  process.stdout.write(`  历史容量: ${formatBytes(a.historyUsed)} / ${formatBytes(a.historyCapacity)}（${pct(a.historyUsed, a.historyCapacity)}，剩余 ${formatBytes(a.historyRemaining)}）\n`);
  process.stdout.write(`  入库峰值: 内容区 ${formatBytes(a.contentTotal)} / ${formatBytes(a.ingestPeak)}（${pct(a.contentTotal, a.ingestPeak)}，剩余 ${formatBytes(a.peakRemaining)}）\n`);
  process.stdout.write(
    `    ├ 正式载荷 ${a.blobFileCount} 份 / ${formatBytes(a.blobBytesOnDisk)}` +
      `（可见版本引用 ${formatBytes(a.liveBlobBytes)}；租约固定 ${formatBytes(a.leasePinnedBytes)}；可回收垃圾 ${formatBytes(a.garbageBytes)} / ${a.garbageBlobCount} 份）\n`,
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
// 离线灾备命令
// ---------------------------------------------------------------------------

function printBackupInitHuman(r: BackupInitReport): void {
  process.stdout.write(
    [
      `\n🧷 灾备基线已建立: ${r.backupRoot}`,
      `  库 ID: ${r.libraryId}`,
      `  基线时间: ${r.baselineAt}`,
      `  基线版本: ${r.baselineVersions} 个；复制载荷 ${r.blobsCopied} 份 / ${formatBytes(r.blobBytesCopied)}`,
      `  日志: 写入 1 个基线帧（此后只允许盘尾追加）`,
      '',
    ].join('\n'),
  );
}

function printBackupSyncHuman(r: BackupSyncReport): void {
  if (!r.online) {
    process.stdout.write(
      `\n⏏ 备份盘离线（${r.backupRoot}），本次不同步；主库保存与回收照常，` +
        `待发箱积压 ${r.pendingOutbox} 次保存，接回后执行 backup sync 即可补送。\n`,
    );
    return;
  }
  process.stdout.write(
    [
      `\n🔄 备份盘已接回并完成只追加同步: ${r.backupRoot}`,
      `  送出完整保存帧: ${r.framesShipped} 个（盘尾追加日志 ${formatBytes(r.journalBytesAppended)}）`,
      `  新增载荷: ${r.blobsCopied} 份 / ${formatBytes(r.blobBytesShipped)}（内容寻址去重后）`,
      `  截断盘尾半次保存: ${r.tornFramesTruncated} 个`,
      `  盘上最后完整保存点: #${r.lastCompleteSeq}；待发箱剩余 ${r.pendingOutbox} 条`,
      '',
    ].join('\n'),
  );
}

function printBackupStatusHuman(r: BackupStatusReport): void {
  process.stdout.write(`\n🗄  离线灾备状态\n`);
  if (!r.configured) {
    process.stdout.write('  尚未配置备份盘（先运行 backup init <备份盘目录>）。\n');
    process.stdout.write(`  主库待发箱积压: ${r.outboxPending} 条\n`);
    return;
  }
  process.stdout.write(`  备份盘: ${r.backupRoot}\n  库 ID: ${r.libraryId}\n  在线: ${r.online ? '是' : '否（离线中，保存/回收不受影响）'}\n`);
  process.stdout.write(`  主库待发箱积压: ${r.outboxPending} 次保存\n`);
  if (r.online) {
    process.stdout.write(
      `  盘上日志帧: ${r.backupFrames} 个；最后完整保存点: #${r.lastCompleteSeq}；` +
        `盘尾半次保存: ${r.tornFrames} 个\n`,
    );
    process.stdout.write(`  盘上载荷: ${r.blobCount} 份 / ${formatBytes(r.blobBytes ?? 0)}\n`);
  }
}

function printBackupRecoverHuman(r: BackupRecoverReport): void {
  process.stdout.write(
    [
      `\n🛟 已从备份盘恢复出库: ${r.targetRoot}`,
      `  恢复点: ${r.point.kind === 'baseline' ? '班前基线' : `本班第 ${r.point.seq} 次完整保存`}`,
      `  可见版本: ${r.versions} 个；随备份保留的已淘汰版本: ${r.archivedVersions} 个`,
      `  物化载荷 ${r.filesRestored} 份 / ${formatBytes(r.bytesRestored)}（含已淘汰版本素材，仍可按备份点取回）`,
      `  忽略盘尾半次保存: ${r.tornFramesIgnored} 个`,
      `  下一次保存将从序号 #${r.nextSeq} 继续编号入库；库 ID 保持 ${r.libraryId}`,
      r.backupDetached
        ? '  该恢复点早于最后完整保存：已与原备份盘脱钩，继续入库不会污染原盘；如需灾备请对新盘 backup init。'
        : '  已接续原备份盘，后续保存可继续往盘尾追加。',
      '',
    ].join('\n'),
  );
}

function cmdBackup(args: ParsedArgs, asJson: boolean): number {
  const root = resolveRoot(args);
  const sub = args.positionals[0];
  const rest = args.positionals.slice(1);
  switch (sub) {
    case 'init': {
      const backupRoot = rest[0];
      if (!backupRoot) throw new SnapshotError('BAD_ARGS', 'backup init 需要备份盘目录: backup init <备份盘目录>');
      const report = runBackupInit(root, resolve(backupRoot));
      if (asJson) emitJson(report);
      else printBackupInitHuman(report);
      return 0;
    }
    case 'sync': {
      const fault = flagString(args.flags, 'fault');
      if (fault !== undefined && fault !== 'torn-journal') {
        throw new SnapshotError('BAD_ARGS', `backup sync 的 --fault 仅支持 torn-journal，实际: ${fault}`);
      }
      const report = runBackupSync(root, { faultTornJournal: fault === 'torn-journal' });
      if (asJson) emitJson(report);
      else printBackupSyncHuman(report);
      return 0;
    }
    case 'status': {
      const report = runBackupStatus(root);
      if (asJson) emitJson(report);
      else printBackupStatusHuman(report);
      return 0;
    }
    case 'recover': {
      const backupRoot = rest[0];
      const targetRoot = rest[1];
      if (!backupRoot || !targetRoot) {
        throw new SnapshotError('BAD_ARGS', 'backup recover 需要两个参数: backup recover <备份盘目录> <新库目录>');
      }
      const atSeqRaw = flagString(args.flags, 'at-seq');
      let atSeq: number | undefined;
      if (atSeqRaw !== undefined) {
        if (!/^\d+$/.test(atSeqRaw.trim())) {
          throw new SnapshotError('BAD_ARGS', `--at-seq 必须是非负整数序号: ${atSeqRaw}`);
        }
        atSeq = Number(atSeqRaw);
      }
      const report = runBackupRecover(resolve(backupRoot), resolve(targetRoot), { atSeq });
      if (asJson) emitJson(report);
      else printBackupRecoverHuman(report);
      return 0;
    }
    default:
      throw new SnapshotError('BAD_ARGS', `未知 backup 子命令: ${sub ?? '（缺省）'}，可用 init|sync|status|recover`);
  }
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
      case 'backup':
        return cmdBackup(args, asJson);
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
