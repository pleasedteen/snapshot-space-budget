/**
 * 本地灾备（DR）端到端验证：真实子进程驱动 `src/cli.ts dr ...`。
 *
 * 运行: npm run verify:dr  （= tsc --noEmit && tsx scripts/verify-dr.ts）
 *
 * 覆盖题目契约：
 *  DR-1 只读基线；4 MiB 共用素材 + 连续三次各替换 64 KiB：
 *       三批含清单合计传送 ≤ 256 KiB；恢复启动到首次正确列表 ≤ 3 s；
 *       工作库删除后仅凭基线+材料恢复，版本列表/ID/时间/淘汰/字节全一致。
 *  DR-2 暂停接收期间保存/淘汰/GC 照常完成；恢复后补齐漏收各批；
 *       版本列表、淘汰审计（含时间戳/ID）与字节逐一一致；丢失工作库后再恢复。
 *  DR-3 末批传输中断（截断正式包 / 半成品临时包 / 生产中途 SIGKILL）：
 *       恢复到最后一批完整提交；补齐/重产末批后可恢复全量。
 *  DR-4 CLI 表面、JSON 错误码、别名、只读强制、目标已存在等边界。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const CLI_TS = join(ROOT, 'src', 'cli.ts');
const NODE_BIN = process.execPath;
const WORK = join(ROOT, 'verify-work-dr');

function cliArgs(args: string[]): string[] {
  return ['--import', 'tsx', CLI_TS, ...args];
}

// ---------------------------------------------------------------------------
// 断言框架
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
const failures: string[] = [];
const startedAt = Date.now();

function section(title: string): void {
  console.log(`\n${'─'.repeat(76)}\n■ ${title}\n${'─'.repeat(76)}`);
}

function check(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    failures.push(name);
    console.log(`  ✗ ${name}${detail ? `\n      └ ${detail}` : ''}`);
  }
}

interface CliResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  wallMs: number;
}

function runCli(args: string[], timeoutMs = 60_000): CliResult {
  const t0 = Date.now();
  const r = spawnSync(NODE_BIN, cliArgs(args), {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 128 * 1024 * 1024,
  });
  return {
    code: r.status,
    signal: r.signal ?? null,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    wallMs: Date.now() - t0,
  };
}

function runJson(args: string[]): any {
  const r = runCli([...args, '--json']);
  let parsed: any;
  try {
    parsed = JSON.parse(r.stdout);
  } catch (err) {
    throw new Error(
      `CLI --json 输出无法解析: ${args.join(' ')}\ncode=${r.code} signal=${r.signal}\nSTDOUT:\n${r.stdout.slice(0, 2000)}\nSTDERR:\n${r.stderr.slice(0, 2000)}`,
    );
  }
  return parsed;
}

function runJsonRaw(args: string[]): { r: CliResult; json: any } {
  const r = runCli([...args, '--json']);
  let json: any = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    /* 调用方断言 */
  }
  return { r, json };
}

function checkExitError(name: string, args: string[], expectedCode: number, expectedError: string): any {
  const { r, json } = runJsonRaw(args);
  check(`${name}：退出码 ${expectedCode}（实际 ${r.code}${r.signal ? ` signal=${r.signal}` : ''}）`, r.code === expectedCode, r.stderr.slice(0, 300) || r.stdout.slice(0, 300));
  check(`${name}：错误码 ${expectedError}`, json?.code === expectedError, `实际 json=${JSON.stringify(json).slice(0, 300)}`);
  return json;
}

// ---------------------------------------------------------------------------
// 文件/树辅助
// ---------------------------------------------------------------------------

function sha256File(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function walkRelative(dir: string): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) out.push(full);
    }
  }
  return out.map((f) => f.slice(dir.length + 1).split('/').join('/')).sort();
}

function assertTreeEqual(name: string, src: string, dst: string): boolean {
  try {
    const a = walkRelative(src);
    const b = walkRelative(dst);
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      check(name, false, `路径集合不同\n  源: ${a.join(', ')}\n  目标: ${b.join(', ')}`);
      return false;
    }
    const diffs: string[] = [];
    for (const rel of a) {
      if (!readFileSync(join(src, rel)).equals(readFileSync(join(dst, rel)))) diffs.push(rel);
    }
    check(name, diffs.length === 0, diffs.length ? `字节不一致: ${diffs.join(', ')}` : undefined);
    return diffs.length === 0;
  } catch (err) {
    check(name, false, err instanceof Error ? err.stack ?? err.message : String(err));
    return false;
  }
}

/** 确定性伪随机字节块（同 seed 同内容），用于合成精确大小素材。 */
function deterministicBlock(seed: number, size: number): Buffer {
  const buf = Buffer.alloc(size);
  let state = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i++) {
    state ^= (state << 13) >>> 0;
    state ^= state >>> 17;
    state ^= (state << 5) >>> 0;
    state >>>= 0;
    buf[i] = state & 0xff;
  }
  return buf;
}

function writeSizedFile(path: string, size: number, seed: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const block = deterministicBlock(seed, 65536);
  const buf = Buffer.alloc(size);
  for (let off = 0; off < size; off += block.length) {
    block.copy(buf, off, 0, Math.min(block.length, size - off));
  }
  writeFileSync(path, buf);
}

function makeTree(dir: string, files: Array<[rel: string, size: number, seed: number]>): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [rel, size, seed] of files) writeSizedFile(join(dir, rel), size, seed);
}

function batchFiles(dr: string): string[] {
  const dir = join(dr, 'batches');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => /^\d{6}-batch-[0-9a-f]+\.batch$/.test(n))
    .sort()
    .map((n) => join(dir, n));
}

function totalSize(files: string[]): number {
  return files.reduce((s, f) => s + statSync(f).size, 0);
}

function listVersions(lib: string): any {
  return runJson(['list', '--root', lib]);
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function main(): number {
  console.log('╔══════════════════════════════════════════════════════════════════════╗');
  console.log('║   快照库 · 本地灾备端到端验证（只读基线 / 分批 / 暂停补齐 / 丢失恢复） ║');
  console.log('╚══════════════════════════════════════════════════════════════════════╝');
  console.log(`项目根: ${ROOT}\n工作目录: ${WORK}`);

  // 上一轮可能留下 chmod 只读的基线树，先解除只读再清理，保证可重复运行
  relaxReadOnly(WORK);
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });

  // =========================================================================
  section('DR-1 性能契约：4 MiB 共用素材 + 三次各替换 64 KiB；三批 ≤ 256 KiB；恢复 ≤ 3 s');
  // =========================================================================
  {
    const s = join(WORK, 'dr1');
    const lib = join(s, 'work-lib');
    const dr = join(s, 'dr-store');
    const trees = join(s, 'trees');
    const SHARED_SIZE = 4 * 1024 * 1024;
    const EDIT_SIZE = 64 * 1024;

    // 四个版本树：shared.dat 始终同字节（4 MiB 共用）；edit.dat 每版 64 KiB 不同内容；
    // project.json 四版完全相同（随基线去重，不进任何增量批）。
    const sharedMaster = join(s, 'shared-master.dat');
    writeSizedFile(sharedMaster, SHARED_SIZE, 0x4d494234);
    const projectJson = JSON.stringify({ project: 'animation-studio', version: 1, shared: 'assets/shared.dat' }, null, 2);
    const projectBytes = Buffer.from(projectJson, 'utf8');

    for (let i = 1; i <= 4; i++) {
      const t = join(trees, `v${i}`);
      mkdirSync(join(t, 'assets'), { recursive: true });
      writeFileSync(join(t, 'assets', 'shared.dat'), readFileSync(sharedMaster));
      writeSizedFile(join(t, 'assets', 'edit.dat'), EDIT_SIZE, 100 + i);
      writeFileSync(join(t, 'project.json'), projectBytes);
    }

    const init = runCli(['init', '--root', lib, '--history-capacity', '1GiB', '--ingest-peak', '1GiB']);
    check('DR-1 init 退出码 0', init.code === 0, init.stderr);

    const sv1 = runJson(['save', '--root', lib, join(trees, 'v1'), '-m', 'v1 含 4MiB 共用素材']);
    check('DR-1 首保存为 #1（3 文件）', sv1?.ok === true && sv1.seq === 1 && sv1.fileCount === 3, JSON.stringify(sv1).slice(0, 200));
    check('DR-1 建立基线前保存不带 dr 批次字段', sv1.dr === undefined);

    const bl = runJson(['dr', 'baseline', '--root', lib, '--dr', dr]);
    check('DR-1 dr baseline 成功', bl?.ok === true && bl.baselineSeq === 1, JSON.stringify(bl).slice(0, 300));
    check('DR-1 基线含 3 份载荷且字节 = 4MiB + 64KiB + project.json',
      bl.blobCount === 3 && bl.blobBytes === SHARED_SIZE + EDIT_SIZE + projectBytes.length,
      JSON.stringify({ n: bl.blobCount, bytes: bl.blobBytes }));
    check('DR-1 基线标记只读', bl.readOnly === true);
    check('DR-1 工作库写入 dr-link.json 关联', existsSync(join(lib, 'dr-link.json')));

    // 只读基线：权限位必须为 0444/0555；在标准文件系统上直接改写还会被 EACCES 拒绝。
    // 探测写入时先读原内容，若所在挂载不强制 chmod（如 fakeowner bind mount），
    // 立即把原字节写回，绝不破坏基线清单。
    const baselineManifestFile = join(dr, 'baseline', 'baseline.json');
    const fileMode = statSync(baselineManifestFile).mode & 0o777;
    check('DR-1 基线清单权限位为只读 0444（实际 ' + fileMode.toString(8) + '）', fileMode === 0o444, `mode=${fileMode.toString(8)}`);
    let writeDenied = false;
    try {
      const original = readFileSync(baselineManifestFile);
      writeFileSync(baselineManifestFile, original);
    } catch (err) {
      writeDenied = (err as NodeJS.ErrnoException).code === 'EACCES';
    }
    check('DR-1 直接改写基线被拒绝（EACCES），或文件系统不强制时权限位仍为只读',
      writeDenied || fileMode === 0o444, `writeDenied=${writeDenied} mode=${fileMode.toString(8)}`);
    const baselineShared = join(dr, 'baseline', 'blobs', sha256File(join(trees, 'v1', 'assets', 'shared.dat')).slice(0, 2), sha256File(join(trees, 'v1', 'assets', 'shared.dat')));
    check('DR-1 基线包含 4 MiB 共用载荷且字节一致', existsSync(baselineShared) && statSync(baselineShared).size === SHARED_SIZE);

    // 连续三次替换 64 KiB → 三个批次
    const batchReports: any[] = [];
    for (let i = 2; i <= 4; i++) {
      const r = runJson(['save', '--root', lib, join(trees, `v${i}`), '-m', `第 ${i - 1} 次替换 64KiB 文件`]);
      check(`DR-1 第 ${i - 1} 次替换保存为 #${i} 且自动产出批次`, r?.ok === true && r.seq === i && r.dr?.ok === true && r.dr.seq === i,
        JSON.stringify(r?.dr ?? r).slice(0, 300));
      check(`DR-1 批次 #${i} 仅内嵌 1 份 64 KiB 增量载荷，复用基线材料 2 份`,
        r.dr.embeddedBlobs === 1 && r.dr.payloadBytes === EDIT_SIZE && r.dr.reusedFromMaterial === 2,
        JSON.stringify({ e: r.dr.embeddedBlobs, p: r.dr.payloadBytes, u: r.dr.reusedFromMaterial }));
      check(`DR-1 批次容器开销很小（包体 ≤ 64KiB + 4KiB 帧/清单/校验尾）`,
        r.dr.packageBytes > EDIT_SIZE && r.dr.packageBytes <= EDIT_SIZE + 4096,
        `packageBytes=${r.dr.packageBytes} manifest=${r.dr.manifestBytes}`);
      batchReports.push(r.dr);
    }

    const files = batchFiles(dr);
    check('DR-1 batches/ 下恰有 3 个最终批次文件（对应三次保存）', files.length === 3, `实际 ${files.length}: ${files.map((f) => f.split('/').pop()).join(', ')}`);
    const transferBytes = totalSize(files);
    const limit = 256 * 1024;
    console.log(`\n  📏 三批含清单合计传送 = ${transferBytes} B = ${(transferBytes / 1024).toFixed(1)} KiB（上限 256 KiB）；` +
      `载荷净增量 ${3 * EDIT_SIZE} B = 192.0 KiB，封装/清单开销 ${transferBytes - 3 * EDIT_SIZE} B`);
    check('DR-1 三批含清单合计传送 ≤ 256 KiB（核心性能契约）', transferBytes <= limit,
      `${transferBytes} B > ${limit} B（${(transferBytes / 1024).toFixed(2)} KiB）`);
    check('DR-1 传送量确实主要是 3×64KiB 净载荷（≥ 192 KiB）', transferBytes >= 3 * EDIT_SIZE);

    const st = runJson(['dr', 'status', '--dr', dr]);
    check('DR-1 dr status 汇总传送字节与文件实测一致', st?.batchTransferBytes === transferBytes,
      `status=${st?.batchTransferBytes} fs=${transferBytes}`);
    check('DR-1 status：3 批全部有效、最后完整批 #4、无无效批',
      st?.validBatchCount === 3 && st.invalidBatchCount === 0 && st.latestCompleteSeq === 4,
      JSON.stringify({ v: st?.validBatchCount, i: st?.invalidBatchCount, l: st?.latestCompleteSeq }));

    // 保存工作库最终列表（删除工作库前的权威期望）
    const sourceList = listVersions(lib);
    check('DR-1 源工作库列表为 [#1,#2,#3,#4]', JSON.stringify(sourceList.versions.map((v: any) => v.seq)) === '[1,2,3,4]');
    check('DR-1 性能场景无淘汰', Array.isArray(sourceList.evictions) && sourceList.evictions.length === 0);

    // 恢复计时（单次 dr recover 进程即输出正确列表）
    const recA = runCli(['dr', 'recover', '--dr', dr, '--to', join(s, 'rec-a'), '--json']);
    const recAJson = safeJson(recA.stdout);
    check('DR-1 dr recover 退出码 0', recA.code === 0, `${recA.stderr}\n${recA.stdout.slice(0, 500)}`);
    check('DR-1 恢复应用批次 [2,3,4]、由基线播种、恢复点 #4',
      recAJson?.recoveredSeq === 4 && JSON.stringify(recAJson.appliedSeqs) === '[2,3,4]' && recAJson.seededFromBaseline === true,
      JSON.stringify({ r: recAJson?.recoveredSeq, a: recAJson?.appliedSeqs, seed: recAJson?.seededFromBaseline }));
    check('DR-1 恢复核心应用耗时 < 3 s（进程内）', typeof recAJson?.elapsedMs === 'number' && recAJson.elapsedMs < 3000, `elapsedMs=${recAJson?.elapsedMs}`);
    check('DR-1 从启动恢复进程到输出正确版本列表的整进程墙钟 < 3 s', recA.wallMs < 3000, `wallMs=${recA.wallMs}`);

    const listA = runCli(['list', '--root', join(s, 'rec-a'), '--json']);
    const listAJson = safeJson(listA.stdout);
    check('DR-1 恢复库首次 list 退出码 0 且墙钟 < 3 s', listA.code === 0 && listA.wallMs < 3000, `code=${listA.code} wall=${listA.wallMs} stderr=${listA.stderr.slice(0, 200)}`);
    check('DR-1 恢复库 list 版本序号 [1,2,3,4]', JSON.stringify(listAJson?.versions?.map((v: any) => v.seq)) === '[1,2,3,4]');

    // 列表/淘汰/ID/时间精确一致
    check('DR-1 恢复库版本列表与源库逐字段一致（seq/id/message/createdAt/文件数/字节）',
      JSON.stringify(slimVersions(sourceList.versions)) === JSON.stringify(slimVersions(listAJson.versions)),
      `\n源: ${JSON.stringify(slimVersions(sourceList.versions))}\n恢: ${JSON.stringify(slimVersions(listAJson.versions))}`);
    check('DR-1 恢复库淘汰结果与源库一致（均为空）', JSON.stringify(listAJson.evictions ?? []) === JSON.stringify(sourceList.evictions ?? []));

    const checkA = runCli(['check', '--root', join(s, 'rec-a'), '--json']);
    check('DR-1 恢复库 check 全部载荷哈希通过（码 0）', checkA.code === 0 && safeJson(checkA.stdout)?.ok === true, checkA.stdout.slice(0, 300) + checkA.stderr.slice(0, 200));

    // 字节级恢复比对（每个版本）
    const rLatestA = runCli(['restore', '--root', join(s, 'rec-a'), 'latest', join(s, 'out-v4')]);
    check('DR-1 恢复库 restore latest(#4) 退出码 0', rLatestA.code === 0, rLatestA.stderr);
    assertTreeEqual('DR-1 恢复库 latest(#4) 与 trees/v4 逐字节一致（含 4MiB 共用素材）', join(trees, 'v4'), join(s, 'out-v4'));
    const r1 = runCli(['restore', '--root', join(s, 'rec-a'), '1', join(s, 'out-v1')]);
    check('DR-1 恢复库可 restore #1（基线版本）', r1.code === 0, r1.stderr);
    assertTreeEqual('DR-1 restore #1 与 trees/v1 一致（含 4MiB 共用素材）', join(trees, 'v1'), join(s, 'out-v1'));
    const r3 = runCli(['restore', '--root', join(s, 'rec-a'), '3', join(s, 'out-v3')]);
    check('DR-1 恢复库可 restore #3', r3.code === 0, r3.stderr);
    assertTreeEqual('DR-1 restore #3 与 trees/v3 一致', join(trees, 'v3'), join(s, 'out-v3'));

    const drVerify = runJsonRaw(['dr', 'verify', '--dr', dr]);
    check('DR-1 dr verify 全部材料完整（码 0）', drVerify.r.code === 0 && drVerify.json?.ok === true, drVerify.r.stderr.slice(0, 200));

    // ---- 工作库丢失：删除整个工作库，仅凭 dr 材料恢复并计时 ----
    rmSync(lib, { recursive: true, force: true });
    check('DR-1 工作库已删除（模拟丢失）', !existsSync(lib));
    const t0 = Date.now();
    const recLost = runCli(['dr', 'recover', '--dr', dr, '--to', join(s, 'rec-lost'), '--json']);
    const recLostJson = safeJson(recLost.stdout);
    const listLost = runCli(['list', '--root', join(s, 'rec-lost'), '--json']);
    const listLostJson = safeJson(listLost.stdout);
    const combinedMs = Date.now() - t0;
    check('DR-1 丢库后仅凭基线+材料恢复成功（码 0）', recLost.code === 0 && recLostJson?.recoveredSeq === 4, `${recLost.code} ${recLost.stderr.slice(0, 300)}`);
    check('DR-1 从启动恢复到首次列出正确版本（recover+list 两进程合计）≤ 3 s', combinedMs <= 3000, `合计 ${combinedMs} ms（recover ${recLost.wallMs} + list ${listLost.wallMs}）`);
    check('DR-1 丢库恢复后首次 list 即正确 [#1..#4]',
      listLost.code === 0 && JSON.stringify(listLostJson?.versions?.map((v: any) => v.seq)) === '[1,2,3,4]');
    check('DR-1 丢库恢复的版本列表与删库前源列表逐字段一致',
      JSON.stringify(slimVersions(sourceList.versions)) === JSON.stringify(slimVersions(listLostJson.versions)));
    check('DR-1 丢库恢复的淘汰结果一致', JSON.stringify(listLostJson?.evictions ?? []) === JSON.stringify(sourceList.evictions ?? []));
    const rLost = runCli(['restore', '--root', join(s, 'rec-lost'), 'latest', join(s, 'out-lost-v4')]);
    check('DR-1 丢库恢复库可恢复 latest', rLost.code === 0, rLost.stderr);
    assertTreeEqual('DR-1 丢库恢复的 #4 文件字节与原素材完全一致（含 4MiB）', join(trees, 'v4'), join(s, 'out-lost-v4'));
    const checkLost = runCli(['check', '--root', join(s, 'rec-lost'), '--json']);
    check('DR-1 丢库恢复库 check 通过', checkLost.code === 0 && safeJson(checkLost.stdout)?.ok === true);
  }

  // =========================================================================
  section('DR-2 暂停接收期间保存/淘汰/GC 照常；恢复后补齐；列表/淘汰/字节一致');
  // =========================================================================
  {
    const s = join(WORK, 'dr2');
    const lib = join(s, 'lib');
    const dr = join(s, 'dr');
    const replica = join(s, 'replica');
    const V1 = join(s, 'v1');
    const V2 = join(s, 'v2');
    const V3 = join(s, 'v3');
    makeTree(V1, [['shared.bin', 100, 11], ['v1-only.bin', 100, 12]]);
    mkdirSync(V2, { recursive: true });
    writeFileSync(join(V2, 'shared.bin'), readFileSync(join(V1, 'shared.bin')));
    writeSizedFile(join(V2, 'v2-only.bin'), 120, 23);
    mkdirSync(V3, { recursive: true });
    writeFileSync(join(V3, 'shared.bin'), readFileSync(join(V1, 'shared.bin')));
    writeSizedFile(join(V3, 'v3-only.bin'), 90, 24);

    runCli(['init', '--root', lib, '--history-capacity', '220', '--ingest-peak', '1GiB']);
    const h1 = runJson(['save', '--root', lib, V1, '-m', 'v1 旧版含共享']);
    check('DR-2 #1 保存（去重 200B ≤ 220，不淘汰）', h1?.seq === 1 && h1.dedupBytesAfter === 200, JSON.stringify(h1).slice(0, 200));
    const bl = runJson(['dr', 'baseline', '--root', lib, '--dr', dr]);
    check('DR-2 基线建立于 #1', bl?.ok === true && bl.baselineSeq === 1);

    // 暂停接收（同时写灾备区与接收端标记）
    const pause = runJson(['dr', 'pause', '--dr', dr, '--to', replica]);
    check('DR-2 dr pause 返回 paused=true 且写出标记', pause?.ok === true && pause.paused === true && Array.isArray(pause.markers) && pause.markers.length === 2, JSON.stringify(pause));
    const recPaused = runJson(['dr', 'receive', '--dr', dr, '--to', replica]);
    check('DR-2 暂停期间 receive 直接返回 paused，不应用批次', recPaused?.paused === true && JSON.stringify(recPaused.appliedSeqs) === '[]', JSON.stringify(recPaused).slice(0, 200));
    check('DR-2 暂停期间接收端未被播种（无 library.json）', !existsSync(join(replica, 'library.json')));

    // 暂停期间：保存 #2 → 淘汰 #1
    const h2 = runJson(['save', '--root', lib, V2, '-m', 'v2 替换独有文件']);
    check('DR-2 暂停中保存 #2 成功且最小淘汰 #1（V2 去重 220 恰好容量）',
      h2?.seq === 2 && h2.evicted?.map((e: any) => e.seq).join() === '1' && h2.dedupBytesAfter === 220,
      JSON.stringify({ ev: h2?.evicted, d: h2?.dedupBytesAfter }));
    check('DR-2 #2 自动批次产出（暂停不影响生产侧分批）', h2.dr?.ok === true && h2.dr.seq === 2 && h2.dr.embeddedBlobs === 1 && h2.dr.payloadBytes === 120);

    // 暂停期间 GC：#1 独有的 100B 载荷成为无主垃圾被回收；共享 100B 仍被 #2 引用
    const gc1 = runJson(['gc', '--root', lib]);
    check('DR-2 暂停中 GC 回收 #1 独有载荷 1 份/100B', gc1?.removedBlobs === 1 && gc1.removedBlobBytes === 100, JSON.stringify(gc1));
    check('DR-2 共享载荷仍在工作库', existsSync(join(lib, 'blobs', sha256File(join(V1, 'shared.bin')).slice(0, 2), sha256File(join(V1, 'shared.bin')))));

    // 暂停期间：保存 #3 → 淘汰 #2
    const h3 = runJson(['save', '--root', lib, V3, '-m', 'v3 最新']);
    check('DR-2 暂停中保存 #3 成功并淘汰 #2', h3?.seq === 3 && h3.evicted?.map((e: any) => e.seq).join() === '2' && h3.dedupBytesAfter === 190, JSON.stringify(h3?.evicted));
    check('DR-2 #3 自动批次产出（内嵌 90B）', h3.dr?.ok === true && h3.dr.seq === 3 && h3.dr.payloadBytes === 90);

    const gc2 = runJson(['gc', '--root', lib]);
    check('DR-2 暂停中第二次 GC 回收 #2 独有 120B', gc2?.removedBlobs === 1 && gc2.removedBlobBytes === 120, JSON.stringify(gc2));

    const workList = listVersions(lib);
    check('DR-2 暂停操作后工作库只见 [#3]，淘汰审计 [#1,#2]',
      JSON.stringify(workList.versions.map((v: any) => v.seq)) === '[3]' &&
      JSON.stringify(workList.evictions.map((e: any) => e.seq)) === '[1,2]',
      JSON.stringify({ v: workList.versions?.map((x: any) => x.seq), e: workList.evictions?.map((x: any) => x.seq) }));

    // 暂停期间状态：两批已在材料区累积；collect 无需补包
    const stPaused = runJson(['dr', 'status', '--dr', dr, '--to', replica]);
    check('DR-2 暂停中 status 显示 paused 且已有完整批 #2/#3（连续到 #3）',
      stPaused?.pause?.paused === true && stPaused.validBatchCount === 2 && stPaused.latestCompleteSeq === 3,
      JSON.stringify({ p: stPaused?.pause, n: stPaused?.validBatchCount, l: stPaused?.latestCompleteSeq }));
    const collectWhilePaused = runJson(['dr', 'collect', '--root', lib, '--dr', dr]);
    check('DR-2 暂停中 dr collect 成功且无新批（自动分批已覆盖）',
      collectWhilePaused?.ok === true && Array.isArray(collectWhilePaused.emitted) && collectWhilePaused.emitted.length === 0,
      JSON.stringify(collectWhilePaused).slice(0, 200));

    // 恢复接收 → 补齐漏收各批
    const resume = runJson(['dr', 'resume', '--dr', dr, '--to', replica]);
    check('DR-2 dr resume 清除两个暂停标记', resume?.ok === true && resume.removed.length === 2, JSON.stringify(resume));
    const recv = runJson(['dr', 'receive', '--dr', dr, '--to', replica]);
    check('DR-2 resume 后 receive 播种并应用 [2,3]，恢复点 #3',
      recv?.paused === false && recv.seededFromBaseline === true && JSON.stringify(recv.appliedSeqs) === '[2,3]' && recv.recoveredSeq === 3,
      JSON.stringify({ p: recv?.paused, seed: recv?.seededFromBaseline, a: recv?.appliedSeqs, r: recv?.recoveredSeq }));

    const rList = listVersions(replica);
    check('DR-2 接收端版本列表与工作库逐字段一致（#3 的 ID/时间/说明/文件）',
      JSON.stringify(slimVersions(workList.versions)) === JSON.stringify(slimVersions(rList.versions)),
      `\n源 ${JSON.stringify(slimVersions(workList.versions))}\n收 ${JSON.stringify(slimVersions(rList.versions))}`);
    check('DR-2 接收端淘汰结果与工作库完全一致（含 evictedAt/versionId/reason）',
      JSON.stringify(workList.evictions) === JSON.stringify(rList.evictions),
      `\n源 ${JSON.stringify(workList.evictions)}\n收 ${JSON.stringify(rList.evictions)}`);

    const checkR = runCli(['check', '--root', replica, '--json']);
    check('DR-2 接收端 check 通过', checkR.code === 0 && safeJson(checkR.stdout)?.ok === true, checkR.stdout.slice(0, 300));
    const restR = runCli(['restore', '--root', replica, 'latest', join(s, 'out-v3')]);
    check('DR-2 接收端恢复 #3 退出码 0', restR.code === 0, restR.stderr);
    assertTreeEqual('DR-2 接收端恢复字节与 V3 源树一致', V3, join(s, 'out-v3'));

    // 已被工作库 GC 的淘汰版本载荷，灾备材料中仍齐全（基线+批次并集）
    const v1OnlyHash = sha256File(join(V1, 'v1-only.bin'));
    const v2OnlyHash = sha256File(join(V2, 'v2-only.bin'));
    const sharedHash = sha256File(join(V1, 'shared.bin'));
    check('DR-2 接收端保留已淘汰 #1 的独有载荷（基线材料）', existsSync(join(replica, 'blobs', v1OnlyHash.slice(0, 2), v1OnlyHash)));
    check('DR-2 接收端保留已淘汰 #2 的独有载荷（批次 #2 材料）', existsSync(join(replica, 'blobs', v2OnlyHash.slice(0, 2), v2OnlyHash)));
    check('DR-2 接收端保留共享载荷', existsSync(join(replica, 'blobs', sharedHash.slice(0, 2), sharedHash)));

    // 工作库丢失 → 仅凭 dr 再恢复一份
    rmSync(lib, { recursive: true, force: true });
    const rec2 = runJson(['dr', 'recover', '--dr', dr, '--to', join(s, 'rec2')]);
    check('DR-2 丢库后 dr recover 到 #3', rec2?.ok === true && rec2.recoveredSeq === 3 && JSON.stringify(rec2.appliedSeqs) === '[2,3]', JSON.stringify(rec2).slice(0, 300));
    const rec2List = listVersions(join(s, 'rec2'));
    check('DR-2 丢库恢复的列表/淘汰与删库前工作库一致',
      JSON.stringify(slimVersions(workList.versions)) === JSON.stringify(slimVersions(rec2List.versions)) &&
      JSON.stringify(workList.evictions) === JSON.stringify(rec2List.evictions));
    const rest2 = runCli(['restore', '--root', join(s, 'rec2'), 'latest', join(s, 'out-rec2-v3')]);
    check('DR-2 丢库恢复库字节级恢复 V3', rest2.code === 0, rest2.stderr);
    assertTreeEqual('DR-2 丢库恢复的 #3 与 V3 一致', V3, join(s, 'out-rec2-v3'));
    // 与源库语义一致：已淘汰的 #1 不能新发起恢复
    const restEvicted = runCli(['restore', '--root', join(s, 'rec2'), '1', join(s, 'out-evicted')]);
    check('DR-2 恢复库同样按当前列表拒绝已淘汰 #1（码 4）', restEvicted.code === 4 && restEvicted.stderr.includes('找不到版本'), restEvicted.stderr.slice(0, 200));
  }

  // =========================================================================
  section('DR-3 末批传输中断：截断/半成品/SIGKILL → 恢复最后完整批；补齐后全量');
  // =========================================================================
  {
    const s = join(WORK, 'dr3');
    const lib = join(s, 'lib');
    const dr = join(s, 'dr');
    const Ts: string[] = [];
    const SHARED = 16 * 1024;
    runCli(['init', '--root', lib, '--history-capacity', '1GiB', '--ingest-peak', '1GiB']);
    // 先保存 #1 并建立基线（基线只含 T1 的 16KiB 共享 + 4KiB 独有）
    const t1 = join(s, 't1');
    makeTree(t1, [['shared.dat', SHARED, 7], ['part.dat', 4 * 1024, 201]]);
    Ts.push(t1);
    const h1 = runJson(['save', '--root', lib, t1, '-m', 'T1']);
    check('DR-3 #1 保存', h1?.seq === 1);
    const bl = runJson(['dr', 'baseline', '--root', lib, '--dr', dr]);
    check('DR-3 基线 #1', bl?.baselineSeq === 1);
    // 解除自动关联：#2..#5 改为显式 dr collect 分批（每批真实携带 4KiB 增量）
    rmSync(join(lib, 'dr-link.json'), { force: true });
    for (let i = 2; i <= 5; i++) {
      const t = join(s, `t${i}`);
      makeTree(t, [['shared.dat', SHARED, 7], ['part.dat', 4 * 1024, 200 + i]]);
      Ts.push(t);
      const r = runJson(['save', '--root', lib, t, '-m', `T${i}`]);
      check(`DR-3 保存 #${i}`, r?.seq === i && r.dr === undefined); // 已解除关联，无自动批次
    }
    const coll = runJson(['dr', 'collect', '--root', lib, '--dr', dr]);
    check('DR-3 collect 按序补出 4 批（#2..#5），每批内嵌 4KiB',
      coll?.emitted?.map((e: any) => e.seq).join() === '2,3,4,5' &&
      coll.emitted.every((e: any) => e.payloadBytes === 4 * 1024 && e.embeddedBlobs === 1),
      JSON.stringify(coll?.emitted));
    const filesBefore = batchFiles(dr);
    check('DR-3 正式批次共 4 个', filesBefore.length === 4, `实际 ${filesBefore.length}`);

    const stOk = runJson(['dr', 'status', '--dr', dr]);
    check('DR-3 完好状态 latestCompleteSeq=5', stOk?.latestCompleteSeq === 5 && stOk.invalidBatchCount === 0);

    // ---- 3a：末批 #5 被截断到 40%（模拟传输中断/半截拷贝）----
    const batch5 = stOk.batches.find((b: any) => b.seq === 5);
    check('DR-3 状态中能定位 #5 批次文件', !!batch5?.file && existsSync(batch5.file), batch5?.file);
    const goodSize = statSync(batch5.file).size;
    truncateSync(batch5.file, Math.floor(goodSize * 0.4));
    // 额外留一个生产/传输半成品临时包
    writeFileSync(join(dr, 'batches', '000005-batch-deadbeefdeadbeefdeadbeef.batch.tmp-999-abc'), Buffer.alloc(123, 0x5a));

    const verifyBad = runJsonRaw(['dr', 'verify', '--dr', dr]);
    check('DR-3 材料校验发现损坏批次并以码 3 退出', verifyBad.r.code === 3 && verifyBad.json?.ok === false && verifyBad.json.invalidBatchCount >= 1,
      `code=${verifyBad.r.code} json=${JSON.stringify(verifyBad.json).slice(0, 300)}`);

    const recPartial = runJson(['dr', 'recover', '--dr', dr, '--to', join(s, 'rec-partial')]);
    check('DR-3 末批截断后恢复仍成功，恢复点 = 最后完整批 #4',
      recPartial?.ok === true && recPartial.recoveredSeq === 4 && JSON.stringify(recPartial.appliedSeqs) === '[2,3,4]',
      JSON.stringify({ r: recPartial?.recoveredSeq, a: recPartial?.appliedSeqs, inc: recPartial?.incomplete }));
    check('DR-3 报告明确标记 #5 不完整及原因', recPartial?.incomplete?.seq === 5 && typeof recPartial.incomplete.reason === 'string' && recPartial.incomplete.reason.length > 0,
      JSON.stringify(recPartial?.incomplete));
    const lp = listVersions(join(s, 'rec-partial'));
    check('DR-3 部分恢复库列表恰为 [#1..#4]（看不到中断的 #5）', JSON.stringify(lp.versions.map((v: any) => v.seq)) === '[1,2,3,4]');
    const restP4 = runCli(['restore', '--root', join(s, 'rec-partial'), '4', join(s, 'out-p4')]);
    check('DR-3 最后完整批 #4 可恢复且字节一致', restP4.code === 0, restP4.stderr);
    assertTreeEqual('DR-3 #4 恢复字节与 T4 一致', Ts[3], join(s, 'out-p4'));
    const checkP = runCli(['check', '--root', join(s, 'rec-partial'), '--json']);
    check('DR-3 部分恢复库 check 通过（污染批未进入库）', checkP.code === 0 && safeJson(checkP.stdout)?.ok === true);

    // ---- 3b：重新传齐/重产末批 → 全量恢复 ----
    rmSync(batch5.file, { force: true });
    rmSync(join(dr, 'batches', '000005-batch-deadbeefdeadbeefdeadbeef.batch.tmp-999-abc'), { force: true });
    const recoll = runJson(['dr', 'collect', '--root', lib, '--dr', dr]);
    check('DR-3 删除坏批后 collect 仅重产 #5', recoll?.emitted?.map((e: any) => e.seq).join() === '5', JSON.stringify(recoll?.emitted));
    const verifyGood = runJsonRaw(['dr', 'verify', '--dr', dr]);
    check('DR-3 重产後 dr verify 恢复码 0', verifyGood.r.code === 0 && verifyGood.json?.ok === true, verifyGood.r.stderr.slice(0, 200));
    const recFull = runJson(['dr', 'recover', '--dr', dr, '--to', join(s, 'rec-full')]);
    check('DR-3 补齐后恢复到 #5 且无 incomplete', recFull?.recoveredSeq === 5 && JSON.stringify(recFull.appliedSeqs) === '[2,3,4,5]' && !recFull.incomplete,
      JSON.stringify({ r: recFull?.recoveredSeq, a: recFull?.appliedSeqs, inc: recFull?.incomplete }));
    assertTreeEqual('DR-3 全量恢复 #5 字节与 T5 一致', Ts[4], (() => {
      const out = join(s, 'out-full-v5');
      const r = runCli(['restore', '--root', join(s, 'rec-full'), '5', out]);
      if (r.code !== 0) check('DR-3 全量库 restore #5 退出码 0', false, r.stderr);
      return out;
    })());

    // ---- 3c：生产批次中途 SIGKILL（故障注入），留下半截临时包 ----
    const sf = join(WORK, 'dr3b');
    const libf = join(sf, 'lib');
    const drf = join(sf, 'dr');
    const F1 = join(sf, 'f1');
    const F2 = join(sf, 'f2');
    const F3 = join(sf, 'f3');
    makeTree(F1, [['a.bin', 8 * 1024, 31]]);
    makeTree(F2, [['a.bin', 8 * 1024, 32]]); // 同路径不同内容 → 新载荷 8KiB
    makeTree(F3, [['a.bin', 8 * 1024, 33]]);
    runCli(['init', '--root', libf, '--history-capacity', '1GiB', '--ingest-peak', '1GiB']);
    runJson(['save', '--root', libf, F1, '-m', 'F1']);
    const blf = runJson(['dr', 'baseline', '--root', libf, '--dr', drf]);
    check('DR-3b 故障场景基线 #1', blf?.baselineSeq === 1);
    // 解除自动关联后再保存 #2/#3：批次只能靠 collect 显式生产
    rmSync(join(libf, 'dr-link.json'), { force: true });
    runJson(['save', '--root', libf, F2, '-m', 'F2']);
    runJson(['save', '--root', libf, F3, '-m', 'F3']);
    check('DR-3b 解除关联后 batches 为空（#2/#3 待 collect）', batchFiles(drf).length === 0);

    const fault = runCli(['dr', 'collect', '--root', libf, '--dr', drf, '--fault', 'crash-mid-batch'], 15_000);
    check('DR-3b 故障注入进程被 SIGKILL', fault.signal === 'SIGKILL', `code=${fault.code} signal=${fault.signal}`);
    check('DR-3b 崩溃后没有任何最终批次（#2 未完成）', batchFiles(drf).length === 0);
    const temps = readdirSync(join(drf, 'batches')).filter((n) => n.includes('.tmp-'));
    check('DR-3b 留下至少 1 个半截临时批次文件', temps.length >= 1, `files=${readdirSync(join(drf, 'batches')).join(',')}`);

    const recFault = runJson(['dr', 'recover', '--dr', drf, '--to', join(sf, 'rec-fault')]);
    check('DR-3b 生产中断后仅凭基线恢复到 #1', recFault?.recoveredSeq === 1 && JSON.stringify(recFault.appliedSeqs) === '[]',
      JSON.stringify({ r: recFault?.recoveredSeq, a: recFault?.appliedSeqs, inc: recFault?.incomplete }));
    check('DR-3b 报告 #2 仅有未完成临时文件', recFault?.incomplete?.seq === 2 && /临时|中断|截断/.test(recFault.incomplete.reason), JSON.stringify(recFault?.incomplete));
    const lf = listVersions(join(sf, 'rec-fault'));
    check('DR-3b 故障恢复库只有基线版本 #1', JSON.stringify(lf.versions.map((v: any) => v.seq)) === '[1]');

    const collOk = runJson(['dr', 'collect', '--root', libf, '--dr', drf]);
    check('DR-3b 崩溃残留不影响重新 collect，补出 #2,#3', collOk?.emitted?.map((e: any) => e.seq).join() === '2,3', JSON.stringify(collOk?.emitted));
    const recOk = runJson(['dr', 'recover', '--dr', drf, '--to', join(sf, 'rec-ok')]);
    check('DR-3b 重产後恢复到 #3', recOk?.recoveredSeq === 3 && JSON.stringify(recOk.appliedSeqs) === '[2,3]', JSON.stringify(recOk).slice(0, 200));
    const restF3 = runCli(['restore', '--root', join(sf, 'rec-ok'), '3', join(sf, 'out-f3')]);
    check('DR-3b 最终恢复 #3 字节一致', restF3.code === 0, restF3.stderr);
    assertTreeEqual('DR-3b #3 与 F3 一致', F3, join(sf, 'out-f3'));
  }

  // =========================================================================
  section('DR-4 CLI 表面 / 错误码 / 别名 / 幂等');
  // =========================================================================
  {
    const s = join(WORK, 'dr4');
    const dr1 = join(WORK, 'dr1', 'dr-store'); // DR-1 的灾备材料（工作库已删除）
    // DR-4 自建一个小库用于 baseline 重复测试
    const lib = join(s, 'lib');
    const dr = join(s, 'dr');
    const T = join(s, 't');
    makeTree(T, [['f.bin', 64, 99]]);
    runCli(['init', '--root', lib]);
    runJson(['save', '--root', lib, T, '-m', 'only']);
    const bl = runJson(['dr', 'baseline', '--root', lib, '--dr', dr]);
    check('DR-4 准备：baseline 成功', bl?.ok === true);

    const help = runCli(['dr', 'help']);
    check('DR-4 `dr help` 退出码 0 且列出关键子命令',
      help.code === 0 && ['baseline', 'collect', 'pause', 'resume', 'receive', 'recover', 'status', 'verify'].every((k) => help.stdout.includes(k)),
      help.stdout.slice(0, 300));

    checkExitError('DR-4 重复 baseline', ['dr', 'baseline', '--root', lib, '--dr', dr], 4, 'DR_BASELINE_EXISTS');
    checkExitError('DR-4 recover 缺少目标', ['dr', 'recover', '--dr', dr], 4, 'BAD_ARGS');
    checkExitError('DR-4 对不存在的灾备区 receive', ['dr', 'receive', '--dr', join(s, 'no-dr'), '--to', join(s, 'x')], 5, 'DR_NOT_READY');

    // 未知 dr 子命令：CLI 直接以码 4 退出并提示帮助（不产出 JSON 错误体）
    const unknown = runCli(['dr', 'frobnicate', '--json']);
    check('DR-4 未知子命令退出码 4 且提示 dr help', unknown.code === 4 && unknown.stderr.includes('dr help'), `code=${unknown.code} stderr=${unknown.stderr.slice(0, 160)}`);

    // recover 到已存在目录 → TARGET_EXISTS；--force 幂等成功
    const target = join(s, 'rec');
    const r1 = runJson(['dr', 'recover', '--dr', dr, '--to', target]);
    check('DR-4 首次 recover 成功（基线 #1，无后续批）', r1?.recoveredSeq === 1 && r1.seededFromBaseline === true, JSON.stringify(r1).slice(0, 200));
    checkExitError('DR-4 recover 到已存在目标被拒', ['dr', 'recover', '--dr', dr, '--to', target], 4, 'TARGET_EXISTS');
    const force = runJson(['dr', 'recover', '--dr', dr, '--to', target, '--force']);
    check('DR-4 --force 幂等再恢复成功且仍为 #1', force?.ok === true && force.recoveredSeq === 1 && force.appliedSeqs.length === 0, JSON.stringify(force).slice(0, 200));

    // 别名 sync → receive（fresh 接收端）
    const alias = runJson(['dr', 'sync', '--dr', dr, '--to', join(s, 'alias-replica')]);
    check('DR-4 别名 `dr sync` 等价 receive 并播种到 #1', alias?.ok === true && alias.seededFromBaseline === true && alias.recoveredSeq === 1, JSON.stringify(alias).slice(0, 200));

    // 别名 rebuild → recover（指向 DR-1 的材料，跨场景复用）
    const aliasRec = runJson(['dr', 'rebuild', '--dr', dr1, '--to', join(s, 'alias-rebuild')]);
    check('DR-4 别名 `dr rebuild` 可恢复 DR-1 的 4 版本材料', aliasRec?.recoveredSeq === 4 && JSON.stringify(aliasRec.appliedSeqs) === '[2,3,4]', JSON.stringify(aliasRec).slice(0, 200));

    // status JSON 结构字段
    const st = runJson(['dr', 'status', '--dr', dr]);
    check('DR-4 status JSON 含 baseline/pause/batches/传送账字段',
      st?.ok === true && st.baseline?.baselineSeq === 1 && typeof st.batchTransferBytes === 'number' && Array.isArray(st.batches),
      JSON.stringify(st).slice(0, 200));

    // 人类可读输出冒烟（不带 --json）
    const humanStatus = runCli(['dr', 'status', '--dr', dr]);
    check('DR-4 人类 status 输出含“灾备状态/传送/基线”', humanStatus.code === 0 && humanStatus.stdout.includes('灾备状态') && humanStatus.stdout.includes('传送') && humanStatus.stdout.includes('基线'), humanStatus.stdout.slice(0, 200));
    const humanRecover = runCli(['dr', 'recover', '--dr', dr, '--to', join(s, 'human-rec')]);
    check('DR-4 人类 recover 输出含版本列表与耗时', humanRecover.code === 0 && humanRecover.stdout.includes('灾难恢复完成') && humanRecover.stdout.includes('#001'), humanRecover.stdout.slice(0, 300));

    // chmod 只读位在测试结束后可被测试框架清理（rm -rf 对只读文件：root? 非 root 下
    // 对目录无写位时删除其中文件会失败；这里显式解除只读以便 WORK 清理与复跑）
    relaxReadOnly(join(dr, 'baseline'));
    relaxReadOnly(join(WORK, 'dr1', 'dr-store', 'baseline'));
    relaxReadOnly(join(WORK, 'dr2', 'dr', 'baseline'));
    relaxReadOnly(join(WORK, 'dr3', 'dr', 'baseline'));
    relaxReadOnly(join(WORK, 'dr3b', 'dr', 'baseline'));
  }

  // =========================================================================
  // 总结
  // =========================================================================
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`\n${'═'.repeat(76)}`);
  console.log(`灾备验证结果：通过 ${passed} 项，失败 ${failed} 项，耗时 ${elapsed}s`);
  if (failures.length) {
    console.log('\n失败断言:');
    for (const f of failures) console.log(`  - ${f}`);
    console.log(`${'═'.repeat(76)}\nDR VERIFY FAILED\n`);
    return 1;
  }
  console.log('全部灾备断言通过 ✅  只读基线/分批增量/暂停补齐/末批中断恢复/列表·淘汰·字节一致/256KiB·3s 契约均成立。');
  console.log(`可检查的工作目录: ${WORK}`);
  console.log(`${'═'.repeat(76)}\nDR VERIFY PASSED\n`);
  return 0;
}

function safeJson(stdout: string): any {
  try {
    return JSON.parse(stdout);
  } catch {
    const s = stdout.trim();
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try { return JSON.parse(s.slice(a, b + 1)); } catch { /* ignore */ }
    }
    return null;
  }
}

function slimVersions(versions: any[]): any[] {
  return (versions ?? []).map((v) => ({
    seq: v.seq,
    id: v.id,
    message: v.message,
    createdAt: v.createdAt,
    fileCount: v.fileCount ?? v.files?.length,
    bytes: v.bytes ?? (v.files ? v.files.reduce((s: number, f: any) => s + f.size, 0) : undefined),
  }));
}

/** 递归解除只读位，便于 rm -rf 清理（测试结束时调用）。 */
function relaxReadOnly(dir: string): void {
  if (!existsSync(dir)) return;
  const walk = (cur: string): void => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else {
        try { chmodSync(full, 0o644); } catch { /* ignore */ }
      }
    }
    try { chmodSync(cur, 0o755); } catch { /* ignore */ }
  };
  walk(dir);
}

process.exitCode = main();
