/**
 * `dr` 命令组：本地灾备（只读基线 + 按提交分批 + 暂停/补齐 + 丢失恢复）。
 *
 * 所有命令同样接受 -r/--root（工作库）、--json；灾备区用 --dr/--store 指定，
 * 接收端/恢复目标用 --to/--replica/--target 指定。位置参数也支持
 * `dr baseline <工作库> <灾备区>`、`dr recover <灾备区> <新库目录>` 等简式。
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { formatBytes, nowIso, sleepMs } from '../fs-util.js';
import { SnapshotError } from '../types.js';
import {
  applyDrStore,
  collectBatches,
  createBaseline,
  drStatus,
  pauseReceive,
  resumeReceive,
  verifyDr,
} from './index.js';

/** 与 src/cli.ts 的 ParsedArgs 结构兼容（避免循环导入解析器）。 */
export interface DrCliArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

const DR_HELP = `
灾备命令组（本地灾备：只读基线 + 每保存一批 + 断点续收 + 丢失恢复）

用法:
  node --import tsx src/cli.ts dr <子命令> [参数] [选项] [--json]

子命令:
  baseline [工作库] [灾备区] [-r <工作库> --dr <灾备区>]
      从已初始化且至少有一个版本的工作库建立一份只读基线（完整元数据快照 +
      全部载荷副本），并在工作库写入 dr-link.json；此后每次 save 自动追加一批。
      一个灾备区只允许一份基线（重复执行报错 DR_BASELINE_EXISTS）。

  collect [工作库] [灾备区] [-r <工作库> --dr <灾备区>]
      按提交顺序把尚未打包的保存补成批次（每次保存一批）；已完整的批次跳过，
      损坏/缺失的批次重新打包。暂停接收不影响生产侧分批。
      故障注入: --fault crash-mid-batch（在首个载荷写入中途 SIGKILL，留半截临时包）

  pause [灾备区] [接收端目录] [--dr <灾备区> [--to <接收端>]]
      暂停接收：之后 dr receive / dr recover 不会应用任何批次；
      工作库的保存、淘汰、GC 照常完成，批次继续在灾备区累积。

  resume [灾备区] [接收端目录]
      恢复接收并清除暂停标记；随后 dr receive 可按序补齐所有漏收批次。

  receive [灾备区] [接收端目录] [--dr <灾备区> --to <接收端>]
      把基线与全部完整连续批次应用/追赶到接收端库（默认 <灾备区>/replica，
      可重复执行，幂等）。遇到中断的末批会停在最后完整批并在报告中给出 incomplete。
      --follow [--interval-ms 500]  循环追赶（常驻进程，供后台接收/演示）
      --hold-barrier <文件>         应用前等待屏障（确定性同步测试）

  recover [灾备区] <新库目录> [--dr <灾备区> --to <新库目录>] [--force]
      工作库丢失后的灾难恢复：仅凭基线与已收到的材料，在新目录重建到
      最后一批完整提交；末批传输中断时自动落到上一完整批。输出含恢复后的
      版本列表与耗时；恢复出的库是标准快照库，可直接 list/restore/check/gc。

  status [灾备区] [接收端目录] [--dr <灾备区> --to <接收端>]
      基线信息、每批序号/字节/校验状态、三批传送合计、连续完整进度、暂停状态。

  verify [灾备区]
      重算基线与每个批次容器/载荷的 sha256 并检查连续性；有问题退出码 3。

  help
      显示本帮助。

典型流程:
  cli init -r work-lib --history-capacity 1GiB
  cli save -r work-lib ./assets-v1 -m '基线素材'
  cli dr baseline -r work-lib --dr dr-store          # 只读基线（含 4MiB 共用素材）
  cli save -r work-lib ./edit-v2 -m '替换 64KiB'     # 自动产生批次 2（仅增量 64KiB）
  cli dr pause --dr dr-store
  cli save -r work-lib ./edit-v3 -m '再替换'         # 暂停期间保存/淘汰/GC 照常
  cli gc -r work-lib
  cli dr resume --dr dr-store
  cli dr receive --dr dr-store --to replica-lib     # 补齐漏收各批
  rm -rf work-lib                                   # 模拟工作库丢失
  cli dr recover --dr dr-store --to recovered-lib   # 仅靠基线+材料恢复到最后完整批
  cli list -r recovered-lib                          # 版本列表/淘汰/字节与原库一致
`;

function flagStr(flags: Map<string, string | boolean>, ...names: string[]): string | undefined {
  for (const n of names) {
    const v = flags.get(n);
    if (typeof v === 'string') return v;
  }
  return undefined;
}

function flagBool(flags: Map<string, string | boolean>, ...names: string[]): boolean {
  return names.some((n) => flags.get(n) === true);
}

function emitJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function rootFromArgs(args: DrCliArgs, subPos: string[]): string | undefined {
  const explicit = flagStr(args.flags, 'root', 'r') ?? process.env.SNAPSHOT_LIBRARY;
  return explicit ?? subPos[0];
}

function storeFromArgs(args: DrCliArgs, subPos: string[], rootProvided: boolean): string | undefined {
  const explicit = flagStr(args.flags, 'dr', 'store', 'dr-dir', 'backup-dir');
  if (explicit) return explicit;
  return rootProvided ? subPos[0] : subPos[1];
}

function targetFromArgs(args: DrCliArgs, subPos: string[], storePosIndex: 0 | 1): string | undefined {
  const explicit = flagStr(args.flags, 'to', 'target', 'replica', 'output');
  if (explicit) return explicit;
  return subPos[storePosIndex + 1];
}

function printBaselineHuman(r: Awaited<ReturnType<typeof createBaseline>>): void {
  process.stdout.write(
    [
      `\n✔ 灾备只读基线已建立`,
      `  灾备区: ${r.store}`,
      `  基线 ID: ${r.baselineId}（覆盖到提交 #${r.baselineSeq}）`,
      `  基线载荷: ${r.blobCount} 份 / ${formatBytes(r.blobBytes)}，已置为只读`,
      `  关联文件: ${r.linked}（此后每次 save 自动追加一个批次）`,
      '',
    ].join('\n'),
  );
}

function printCollectHuman(r: ReturnType<typeof collectBatches>): void {
  process.stdout.write(`\n📦 分批收取完成（灾备区: ${r.store}，基线到 #${r.baselineSeq}）\n`);
  if (r.emitted.length === 0) {
    process.stdout.write(`  没有需要补的批次；已有完整批次/基线覆盖序号: ${r.alreadyComplete.join(', ') || '（无）'}\n`);
  } else {
    for (const e of r.emitted) {
      process.stdout.write(
        `  + 批次 #${String(e.seq).padStart(6, '0')} ${e.batchId}：容器 ${formatBytes(e.packageBytes)}` +
          `（内嵌载荷 ${e.embeddedBlobs} 份 / ${formatBytes(e.payloadBytes)}）\n`,
      );
    }
    process.stdout.write(`  本次新产 ${r.emitted.length} 批；灾备区有效批次传送合计 ${formatBytes(r.totalBatchBytes)}\n`);
  }
  if (r.missingJournal) {
    process.stdout.write('  注意：工作库缺少提交日志（旧版库），仅能按当前可见版本补批。\n');
  }
  process.stdout.write('\n');
}

function printApplyHuman(r: ReturnType<typeof applyDrStore>): void {
  if (r.paused) {
    process.stdout.write(
      `\n⏸ 接收处于暂停状态（标记: ${r.pausedMarker}），未应用任何批次。\n` +
        `  基线 #${r.baselineSeq} / 接收端当前恢复点 #${r.recoveredSeq}；运行 dr resume 后再 receive/recover。\n\n`,
    );
    return;
  }
  process.stdout.write(`\n🛰 灾备接收完成（${r.elapsedMs} ms）\n`);
  process.stdout.write(`  灾备区: ${r.store}\n  接收端库: ${r.replica}${r.seededFromBaseline ? '（已由基线播种）' : '（已存在，增量追赶）'}\n`);
  if (r.appliedSeqs.length) {
    process.stdout.write(`  本次应用批次: ${r.appliedSeqs.map((s) => `#${s}`).join(', ')}\n`);
  } else {
    process.stdout.write(`  本次无新批次需要应用（已应用: ${r.alreadyAppliedSeqs.map((s) => `#${s}`).join(', ') || '无'}）\n`);
  }
  process.stdout.write(`  恢复到最后完整提交: #${r.recoveredSeq}（nextSeq=${r.nextSeq}）\n`);
  if (r.incomplete) {
    process.stdout.write(
      `  ⚠ 末批不完整/中断，已停在上一完整批 #${r.recoveredSeq}：序号 #${r.incomplete.seq ?? '?'} —— ${r.incomplete.reason}\n` +
        (r.incomplete.file ? `    材料: ${r.incomplete.file}\n` : ''),
    );
  }
  if (r.invalidBatches.length) {
    process.stdout.write(`  巡检发现 ${r.invalidBatches.length} 个无效批次文件:\n`);
    for (const b of r.invalidBatches) process.stdout.write(`    - ${b.file} [${b.reason}]\n`);
  }
  if (r.partialTempCount > 0) {
    process.stdout.write(`  另有 ${r.partialTempCount} 个未完成临时文件（不影响完整前缀）。\n`);
  }
  process.stdout.write(`  当前版本列表（${r.versions.length} 个可见版本，淘汰审计 ${r.evictions.length} 条）:\n`);
  for (const v of r.versions) {
    const time = v.createdAt.replace('T', ' ').slice(0, 19);
    process.stdout.write(`    #${String(v.seq).padStart(3, '0')}  ${time}  ${v.message}  [${v.fileCount} 文件 / ${formatBytes(v.bytes)}]  ${v.id}\n`);
  }
  process.stdout.write('\n');
}

function printStatusHuman(r: ReturnType<typeof drStatus>): void {
  process.stdout.write(`\n📡 灾备状态（${r.store}）\n`);
  process.stdout.write(
    `  基线: ${r.baseline.baselineId} 覆盖到 #${r.baseline.baselineSeq}，载荷 ${r.baseline.blobCount} 份 / ${formatBytes(r.baseline.blobBytes)}（只读=${r.baseline.readOnly}）\n`,
  );
  process.stdout.write(`  接收暂停: ${r.pause.paused ? `是（${r.pause.marker}）` : '否'}\n`);
  process.stdout.write(
    `  批次: 有效 ${r.validBatchCount} / 无效 ${r.invalidBatchCount}，临时半截 ${r.partialTemps.length} 个；` +
      `三批（及全部有效批）含清单合计传送 ${formatBytes(r.batchTransferBytes)}（${r.batchTransferBytes} B），其中载荷 ${formatBytes(r.batchPayloadBytes)}\n`,
  );
  process.stdout.write(`  连续完整进度: 最后完整批 #${r.latestCompleteSeq}；${r.gapSeq === null ? '无断档' : `断档于 #${r.gapSeq}`}\n`);
  if (r.batches.length) {
    process.stdout.write('  批次明细:\n');
    for (const b of r.batches) {
      const flag = b.valid ? '✔' : '✗';
      process.stdout.write(
        `    ${flag} #${String(b.seq).padStart(6, '0')} ${b.name}  ${formatBytes(b.packageBytes)}` +
          `（清单 ${b.manifestBytes}B / 载荷 ${b.embeddedBlobs} 份 ${formatBytes(b.payloadBytes)}）` +
          (b.message ? `  ${b.message}` : '') +
          (b.valid ? '' : `  无效: ${b.invalidReason}`) +
          '\n',
      );
    }
  }
  for (const t of r.partialTemps) process.stdout.write(`    · 临时文件 ${t.name}（${formatBytes(t.size)}，未最终化）\n`);
  if (r.replica) {
    if (r.replica.initialized) {
      process.stdout.write(
        `  接收端 ${r.replica.root}: 已初始化，恢复点 #${r.replica.recoveredSeq}，可见版本 [${r.replica.versionSeqs.join(', ')}]，淘汰 ${r.replica.evictionCount} 条\n`,
      );
    } else {
      process.stdout.write(`  接收端 ${r.replica.root}: 尚未播种\n`);
    }
  }
  process.stdout.write('\n');
}

function printVerifyHuman(r: ReturnType<typeof verifyDr>): void {
  process.stdout.write(`\n🔍 灾备材料完整性校验（最近检查 ${nowIso()}）\n`);
  process.stdout.write(`  基线载荷: 校验 ${r.baseline.checked} 份，问题 ${r.baseline.corrupt.length} 个\n`);
  for (const c of r.baseline.corrupt) process.stdout.write(`    ✗ 基线 ${c.hash} ${c.reason}\n`);
  for (const b of r.batches) {
    process.stdout.write(
      `  ${b.valid ? '✔' : '✗'} 批次 #${String(b.seq).padStart(6, '0')} ${b.name}（${formatBytes(b.packageBytes)}）` +
        (b.valid ? '' : ` — ${b.reason}`) + '\n',
    );
  }
  process.stdout.write(`  未完成临时文件: ${r.partialTempCount}；最后连续完整批 #${r.latestCompleteSeq}\n`);
  process.stdout.write(r.ok ? '  ✔ 基线与全部批次完整且连续。\n\n' : '  ✗ 灾备材料存在问题（见上）。\n\n');
}

// ---------------------------------------------------------------------------

export function runDrCommand(args: DrCliArgs): number {
  const sub = args.positionals[0] ?? 'help';
  const subPos = args.positionals.slice(1);
  const asJson = args.flags.get('json') === true;

  const emitOrHuman = <T>(report: T, human: (r: T) => void): void => {
    if (asJson) emitJson(report);
    else human(report);
  };

  switch (sub) {
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(DR_HELP);
      return 0;

    case 'baseline':
    case 'base':
    case 'init-baseline':
    case 'create-baseline': {
      const rootProvided = Boolean(flagStr(args.flags, 'root', 'r') ?? process.env.SNAPSHOT_LIBRARY);
      const root = rootFromArgs(args, subPos);
      const store = storeFromArgs(args, subPos, rootProvided);
      if (!root) throw new SnapshotError('BAD_ARGS', 'dr baseline 需要工作库：-r/--root <工作库> 或第一个位置参数');
      if (!store) throw new SnapshotError('BAD_ARGS', 'dr baseline 需要灾备区：--dr/--store <灾备目录> 或第二个位置参数');
      const report = createBaseline(resolve(root), resolve(store));
      emitOrHuman(report, printBaselineHuman);
      return 0;
    }

    case 'collect':
    case 'export':
    case 'pack':
    case 'emit':
    case 'batch': {
      const rootProvided = Boolean(flagStr(args.flags, 'root', 'r') ?? process.env.SNAPSHOT_LIBRARY);
      const root = rootFromArgs(args, subPos);
      const store = storeFromArgs(args, subPos, rootProvided);
      if (!root) throw new SnapshotError('BAD_ARGS', 'dr collect 需要工作库：-r/--root <工作库> 或第一个位置参数');
      if (!store) throw new SnapshotError('BAD_ARGS', 'dr collect 需要灾备区：--dr/--store <灾备目录> 或第二个位置参数');
      const fault = flagStr(args.flags, 'fault') ?? 'none';
      if (fault !== 'none' && fault !== 'crash-mid-batch') {
        throw new SnapshotError('BAD_ARGS', `非法 --fault 值: ${fault}（仅支持 crash-mid-batch）`);
      }
      const report = collectBatches(resolve(root), resolve(store), {
        fault: fault === 'crash-mid-batch' ? 'crash-mid-batch' : undefined,
      });
      emitOrHuman(report, printCollectHuman);
      return 0;
    }

    case 'pause':
    case 'pause-receive':
    case 'stop-receive': {
      const store = flagStr(args.flags, 'dr', 'store', 'dr-dir', 'backup-dir') ?? subPos[0];
      const replica = targetFromArgs(args, subPos, 0);
      if (!store) throw new SnapshotError('BAD_ARGS', 'dr pause 需要灾备区目录：--dr <灾备目录> 或第一个位置参数');
      const report = pauseReceive(resolve(store), replica ? resolve(replica) : undefined);
      if (asJson) emitJson({ ok: true, paused: true, ...report });
      else process.stdout.write(`\n⏸ 已暂停接收，标记写入:\n${report.markers.map((m) => `  - ${m}`).join('\n')}\n`);
      return 0;
    }

    case 'resume':
    case 'start-receive':
    case 'continue': {
      const store = flagStr(args.flags, 'dr', 'store', 'dr-dir', 'backup-dir') ?? subPos[0];
      const replica = targetFromArgs(args, subPos, 0);
      if (!store) throw new SnapshotError('BAD_ARGS', 'dr resume 需要灾备区目录：--dr <灾备目录> 或第一个位置参数');
      const report = resumeReceive(resolve(store), replica ? resolve(replica) : undefined);
      if (asJson) emitJson({ ok: true, paused: false, ...report });
      else process.stdout.write(`\n▶ 已恢复接收，清除标记:\n${report.removed.map((m) => `  - ${m}`).join('\n') || '  （本就没有暂停标记）'}\n`);
      return 0;
    }

    case 'receive':
    case 'sync':
    case 'apply':
    case 'pull':
    case 'ingest': {
      const store = flagStr(args.flags, 'dr', 'store', 'dr-dir', 'backup-dir') ?? subPos[0];
      if (!store) throw new SnapshotError('BAD_ARGS', 'dr receive 需要灾备区目录：--dr <灾备目录> 或第一个位置参数');
      const replica =
        flagStr(args.flags, 'to', 'target', 'replica', 'output') ??
        (subPos[1] ? resolve(subPos[1]) : resolve(store, 'replica'));
      const barrier = flagStr(args.flags, 'hold-barrier');
      const follow = flagBool(args.flags, 'follow');
      const intervalRaw = flagStr(args.flags, 'interval-ms');
      const intervalMs = intervalRaw !== undefined ? Number(intervalRaw) : 500;
      if (!Number.isFinite(intervalMs) || intervalMs < 0) throw new SnapshotError('BAD_ARGS', '--interval-ms 必须是非负毫秒数');

      const runOnce = (): ReturnType<typeof applyDrStore> =>
        applyDrStore(resolve(store), { replica: resolve(replica), holdBarrier: barrier });

      if (!follow) {
        const report = runOnce();
        emitOrHuman(report, printApplyHuman);
        // 能重建到完整连续前缀即视为成功；末批损坏/中断只在报告中标记，
        // 硬错误（基线缺失、清单引用缺失等）由异常路径返回非零。
        return 0;
      }

      // 常驻追赶模式：每轮应用全部待收批次；暂停时空转等待。
      process.stdout.write(`[dr receive --follow] 开始循环追赶 ${resolve(store)} → ${resolve(replica)}，间隔 ${intervalMs}ms（Ctrl-C 退出）\n`);
      for (;;) {
        const r = runOnce();
        const line =
          `[${nowIso().replace('T', ' ').slice(0, 19)}] paused=${r.paused} applied=[${r.appliedSeqs.join(',')}] ` +
          `recovered=#${r.recoveredSeq} pending=[${r.pendingSeqs.join(',')}]` +
          (r.incomplete ? ` incomplete=#${r.incomplete.seq}` : '');
        process.stdout.write(`${line}\n`);
        sleepMs(intervalMs);
      }
    }

    case 'recover':
    case 'restore-dr':
    case 'dr-restore':
    case 'rebuild':
    case 'disaster-recover': {
      const store = flagStr(args.flags, 'dr', 'store', 'dr-dir', 'backup-dir') ?? subPos[0];
      const target =
        flagStr(args.flags, 'to', 'target', 'replica', 'output') ?? subPos[1];
      if (!store) throw new SnapshotError('BAD_ARGS', 'dr recover 需要灾备区：--dr <灾备目录> 或第一个位置参数');
      if (!target) throw new SnapshotError('BAD_ARGS', 'dr recover 需要新库目录：--to <新库目录> 或第二个位置参数');
      const targetAbs = resolve(target);
      const force = flagBool(args.flags, 'force');
      if (existsSync(targetAbs) && !force) {
        throw new SnapshotError(
          'TARGET_EXISTS',
          `恢复目标目录已存在: ${targetAbs}。灾难恢复请指定一个不存在的新目录；如要对已有接收端增量追赶请用 dr receive，` +
            `或加 --force 在原目录上幂等重建/续收。`,
        );
      }
      const report = applyDrStore(resolve(store), { replica: targetAbs });
      // 恢复命令的人类输出即包含“首次正确版本列表”，JSON 同样带 versions 与耗时。
      emitOrHuman(
        { ...report, command: 'dr recover', target: targetAbs },
        (r) => {
          process.stdout.write(`\n🚨 灾难恢复完成（仅使用基线与已收到的材料，核心应用耗时 ${r.elapsedMs} ms）\n`);
          printApplyHuman(r);
          process.stdout.write(`  恢复库路径: ${targetAbs}（可用 list/restore/check 直接使用）\n\n`);
        },
      );
      return 0;
    }

    case 'status':
    case 'info':
    case 'state':
    case 'list-batches': {
      const store = flagStr(args.flags, 'dr', 'store', 'dr-dir', 'backup-dir') ?? subPos[0];
      if (!store) throw new SnapshotError('BAD_ARGS', 'dr status 需要灾备区目录：--dr <灾备目录> 或第一个位置参数');
      const replica = flagStr(args.flags, 'to', 'target', 'replica', 'output') ?? subPos[1];
      const report = drStatus(resolve(store), replica ? resolve(replica) : undefined);
      emitOrHuman(report, printStatusHuman);
      return 0;
    }

    case 'verify':
    case 'check': {
      const store = flagStr(args.flags, 'dr', 'store', 'dr-dir', 'backup-dir') ?? subPos[0];
      if (!store) throw new SnapshotError('BAD_ARGS', 'dr verify 需要灾备区目录：--dr <灾备目录> 或第一个位置参数');
      const report = verifyDr(resolve(store));
      emitOrHuman(report, printVerifyHuman);
      return report.ok ? 0 : 3;
    }

    default:
      process.stderr.write(`未知 dr 子命令: ${sub}\n运行 ` + '`node --import tsx src/cli.ts dr help` 查看用法。\n');
      return 4;
  }
}
