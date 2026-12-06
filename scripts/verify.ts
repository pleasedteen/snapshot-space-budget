/**
 * 一键端到端验证：在本机用真实子进程跑通快照库的全部关键契约。
 *
 * 运行: npm run verify  （= tsc --noEmit && tsx scripts/verify.ts）
 * 产出: 可读的中文场景报告 + 断言计数；任一断言失败则进程以非零码退出。
 *
 * 覆盖：
 *  1. 自带夹具：保存/列表/跨路径+跨版本去重/字节级恢复/版本选择/错误处理
 *  2. 历史容量最小淘汰、入库峰值全程约束、失败全保留、GC 回收已淘汰未回收载荷、dry-run
 *  3. 多进程：暂停的恢复持有租约固定已淘汰版本；暂停期间保存与 GC 仍完成；
 *     GC 保留 pinned 内容、回收其他垃圾；恢复结束后新恢复按当前列表拒绝旧版本
 *  4. 损坏内容：恢复报告受影响文件且目标不发布；其他版本可恢复；check 报警；
 *     保存复用前校验并自愈损坏载荷
 *  5. kill -9：提交前/暂存中两种崩溃；重开只见完整提交；死租约/死锁恢复；残留可回收
 *  6. 512 份 4KiB 不同素材打包归档（正式载荷区 ≤8 个卷文件）；原路径/字节恢复；
 *     半版保留+在线收紧历史容量淘汰旧版；暂停的旧恢复读全 512 份；新恢复按当前列表拒绝旧版；
 *     恢复结束后 GC 整卷删除实释额外 1MiB；保留素材完整恢复；重复保存走卷复用前校验
 *  7. 256KiB 峰值余量下的卷压缩：新旧副本同计上限、超峰挂起；GC 被 SIGKILL 后
 *     重开仍可恢复可见版本，续跑累计释放 1MiB；峰值门控微场景；旧扁平库按原版本编号兼容
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const CLI_TS = join(ROOT, 'src', 'cli.ts');
const NODE_BIN = process.execPath;
const WORK = join(ROOT, 'verify-work');
const FIXTURES = join(ROOT, 'fixtures');

/** 直接以 `node --import tsx` 运行 CLI：CLI 即子进程主进程，故障注入的 SIGKILL 可被观测到。 */
function cliArgs(args: string[]): string[] {
  return ['--import', 'tsx', CLI_TS, ...args];
}

// ---------------------------------------------------------------------------
// 测试框架
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
const failures: string[] = [];
const startedAt = Date.now();

function section(title: string): void {
  console.log(`\n${'─'.repeat(72)}\n■ ${title}\n${'─'.repeat(72)}`);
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

function failDetail(err: unknown): string {
  return err instanceof Error ? err.stack ?? err.message : String(err);
}

// ---------------------------------------------------------------------------
// 进程调用辅助（每个 CLI 调用都是独立操作系统进程）
// ---------------------------------------------------------------------------

interface CliResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], timeoutMs = 60_000): CliResult {
  const r = spawnSync(NODE_BIN, cliArgs(args), {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { code: r.status, signal: r.signal ?? null, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function runJson(args: string[]): any {
  const r = runCli([...args, '--json']);
  let parsed: any;
  try {
    parsed = JSON.parse(r.stdout);
  } catch (err) {
    throw new Error(
      `CLI --json 输出无法解析: ${args.join(' ')}\ncode=${r.code} signal=${r.signal}\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`,
    );
  }
  if (parsed?.ok === false) {
    // 错误 JSON 由调用方按场景断言；这里直接返回以便检查 code/details
  }
  return parsed;
}

function runJsonExpectError(args: string[], expectedCode: number, expectedErrorCode: string): any {
  const r = runCli([...args, '--json']);
  check(`退出码 ${expectedCode}（实际 ${r.code}）`, r.code === expectedCode, `stderr: ${r.stderr.slice(0, 300)}`);
  let parsed: any = null;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    check('错误输出为 JSON', false, r.stdout.slice(0, 300));
  }
  check(`错误码 ${expectedErrorCode}`, parsed?.code === expectedErrorCode, `实际: ${parsed?.code ?? r.stdout.slice(0, 200)}`);
  return parsed;
}

function startCli(args: string[]): { child: ChildProcess; output: () => string } {
  const child = spawn(NODE_BIN, cliArgs(args), {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout?.on('data', (d: Buffer) => (out += d.toString('utf8')));
  child.stderr?.on('data', (d: Buffer) => (out += d.toString('utf8')));
  return { child, output: () => out };
}

function waitChildClose(handle: { child: ChildProcess }, timeoutMs = 20_000): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      handle.child.kill('SIGKILL');
      reject(new Error('后台 CLI 进程超时未退出'));
    }, timeoutMs);
    handle.child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal });
    });
    handle.child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, intervalMs = 150): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(intervalMs);
  }
  return predicate();
}

/** 直接轮询 library.json 等待某个 restore 租约出现（避免高频拉起 CLI 子进程）。 */
async function waitForRestoreLease(lib: string, seq: number, fileCount: number, timeoutMs = 12_000): Promise<boolean> {
  const metaFile = join(lib, 'library.json');
  return waitFor(() => {
    try {
      const meta = readJsonFile(metaFile);
      return meta.leases?.some(
        (l: any) => l.kind === 'restore' && l.restore?.seq === seq && l.restore?.files?.length === fileCount,
      ) === true;
    } catch {
      return false;
    }
  }, timeoutMs, 100);
}

// ---------------------------------------------------------------------------
// 文件/夹具辅助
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
  return out
    .map((f) => f.slice(dir.length + 1).split('/').join('/'))
    .sort();
}

/** 比较两棵目录树：相对路径集合一致且每个文件字节相同。 */
function assertTreeEqual(name: string, src: string, dst: string): boolean {
  try {
    const a = walkRelative(src);
    const b = walkRelative(dst);
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      check(name, false, `路径集合不同\n  源: ${a.join(', ')}\n  目标: ${b.join(', ')}`);
      return false;
    }
    let same = true;
    const diffs: string[] = [];
    for (const rel of a) {
      const ba = readFileSync(join(src, rel));
      const bb = readFileSync(join(dst, rel));
      if (!ba.equals(bb)) {
        same = false;
        diffs.push(rel);
      }
    }
    check(name, same, diffs.length ? `字节不一致文件: ${diffs.join(', ')}` : undefined);
    return same;
  } catch (err) {
    check(name, false, failDetail(err));
    return false;
  }
}

/** 生成精确大小、内容由 seed 决定的确定性文件（前 8 字节编码 seed，保证不同 seed 不同内容）。 */
function sizedBytes(seed: number, size: number): Buffer {
  const buf = Buffer.alloc(size);
  buf.writeUInt32LE(seed >>> 0, 0);
  buf.writeUInt32LE(size >>> 0, 4);
  let state = (seed * 2654435761) >>> 0 || 1;
  for (let i = 8; i < size; i++) {
    state ^= (state << 13) >>> 0;
    state ^= state >>> 17;
    state ^= (state << 5) >>> 0;
    state >>>= 0;
    buf[i] = state & 0xff;
  }
  return buf;
}

function makeTree(dir: string, files: Array<[rel: string, size: number, seed: number]>): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [rel, size, seed] of files) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, sizedBytes(seed, size));
  }
}

/** 从子进程混合输出中宽松提取 JSON 对象。 */
function parseJsonLoose(text: string): any {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new Error(`无法从输出解析 JSON: ${trimmed.slice(0, 300)}`);
  }
}

function blobFilePath(lib: string, hash: string): string {
  return join(lib, 'blobs', hash.slice(0, 2), hash);
}

function countFiles(dir: string): number {
  if (!existsSync(dir)) return 0;
  return walkRelative(dir).length;
}

function totalFileBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  return walkRelative(dir).reduce((s, rel) => s + statSync(join(dir, rel)).size, 0);
}

/** pack 布局：列出 blobs/packs 下的正式卷文件（vol-XXXXXX.pack），按序号排序。 */
function listPackFiles(lib: string): string[] {
  const dir = join(lib, 'blobs', 'packs');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => /^vol-\d{6}\.pack$/.test(n))
    .sort();
}

function readJsonFile(file: string): any {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** 从已有源树中复制指定相对路径子集（保留相对目录与逐字节内容）。 */
function copyTreeSubset(src: string, dst: string, rels: string[]): void {
  rmSync(dst, { recursive: true, force: true });
  mkdirSync(dst, { recursive: true });
  for (const rel of rels) {
    const from = join(src, rel);
    const to = join(dst, rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}

/** 计算若干源树全部文件的哈希去重字节并集（模拟历史容量口径）。 */
function unionDedupBytes(dirs: string[]): { bytes: number; hashes: Set<string> } {
  const map = new Map<string, number>();
  for (const d of dirs) {
    for (const rel of walkRelative(d)) {
      const full = join(d, rel);
      const h = sha256File(full);
      if (!map.has(h)) map.set(h, statSync(full).size);
    }
  }
  let bytes = 0;
  for (const s of map.values()) bytes += s;
  return { bytes, hashes: new Set(map.keys()) };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  console.log('╔══════════════════════════════════════════════════════════════════════╗');
  console.log('║   动画工作室本地快照库 —— 端到端验证（TypeScript + Node.js 子进程）   ║');
  console.log('╚══════════════════════════════════════════════════════════════════════╝');
  console.log(`项目根: ${ROOT}`);
  console.log(`工作目录: ${WORK}`);

  // 自带夹具缺失时自动重建（正常仓库已附带）
  if (!existsSync(join(FIXTURES, 'manifest.json'))) {
    console.log('夹具缺失，先运行 npm run fixtures 生成…');
    const gen = spawnSync('npm', ['run', 'fixtures'], { cwd: ROOT, encoding: 'utf8' });
    if (gen.status !== 0) {
      console.error(gen.stdout, gen.stderr);
      return 1;
    }
  }

  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });

  // =========================================================================
  section('场景 1 / 7：自带夹具 · 保存 · 列表 · 跨路径/跨版本去重 · 字节级恢复');
  // =========================================================================
  {
    const s = join(WORK, 's1');
    const lib = join(s, 'lib');
    const fv1 = join(FIXTURES, 'studio-v1');
    const fv2 = join(FIXTURES, 'studio-v2');
    const fv3 = join(FIXTURES, 'studio-v3');
    const fdup = join(FIXTURES, 'duplicate-demo');

    const init = runCli(['init', '--root', lib, '--history-capacity', '64MiB', '--ingest-peak', '128MiB']);
    check('init 退出码 0', init.code === 0, init.stderr);

    const sv1 = runJson(['save', '--root', lib, fv1, '-m', 'v1 开场镜头']);
    check('保存夹具 v1 成功且为 #1', sv1?.ok === true && sv1.seq === 1 && sv1.fileCount === 5, JSON.stringify(sv1).slice(0, 200));

    const sv2 = runJson(['save', '--root', lib, fv2, '-m', 'v2 修订加镜头']);
    check('保存夹具 v2 为 #2', sv2?.seq === 2 && sv2.fileCount === 6);
    check('v2 复用 v1 的 2 份共享载荷（frame_002、logo）', sv2?.reusedBlobs === 2 && sv2.newBlobs === 4,
      `reused=${sv2?.reusedBlobs} new=${sv2?.newBlobs}`);

    const sv3 = runJson(['save', '--root', lib, fv3, '-m', 'v3 结尾终版']);
    check('保存夹具 v3 为 #3', sv3?.seq === 3 && sv3.fileCount === 5);

    const sdup = runJson(['save', '--root', lib, fdup, '-m', '跨路径相同内容']);
    check('跨路径重复树保存为 #4（3 文件）', sdup?.seq === 4 && sdup.fileCount === 3);
    check('同一版本内跨路径相同内容只新增 1 份载荷、复用 1 份', sdup?.newBlobs === 2 && sdup?.reusedBlobs === 1,
      `new=${sdup?.newBlobs} reused=${sdup?.reusedBlobs}`);

    const list = runJson(['list', '--root', lib]);
    check('list 列出 4 个可见版本且序号为 1..4', JSON.stringify(list?.versions?.map((v: any) => v.seq)) === '[1,2,3,4]');

    const expected = unionDedupBytes([fv1, fv2, fv3, fdup]);
    const stats = runJson(['stats', '--root', lib]);
    const a = stats?.accounting;
    check('历史容量口径 = 四棵源树全部哈希去重字节', a?.historyUsed === expected.bytes,
      `stats=${a?.historyUsed} expected=${expected.bytes}`);
    check('载荷文件数 = 去重哈希总数（跨路径/跨版本共用一份）', a?.blobFileCount === expected.hashes.size,
      `blobFiles=${a?.blobFileCount} expected=${expected.hashes.size}`);
    check('内容区字节等于去重载荷字节（无淘汰、无暂存）', a?.contentTotal === expected.bytes && a?.stagingBytes === 0,
      `content=${a?.contentTotal}`);

    // 恢复到新目录并逐字节比对
    const r1 = runCli(['restore', '--root', lib, '1', join(s, 'restored-v1')]);
    check('恢复 #1 退出码 0', r1.code === 0, `${r1.stdout}\n${r1.stderr}`);
    assertTreeEqual('恢复 #1 与 fixtures/studio-v1 路径和字节完全一致', fv1, join(s, 'restored-v1'));

    const rV = runCli(['restore', '--root', lib, 'v2', join(s, 'restored-v2')]);
    check('支持 v2 选择器恢复', rV.code === 0, rV.stderr);
    assertTreeEqual('恢复 v2 与 fixtures/studio-v2 完全一致', fv2, join(s, 'restored-v2'));

    const rLatest = runCli(['restore', '--root', lib, 'latest', join(s, 'restored-latest')]);
    check('latest 恢复最新 #4（跨路径重复树）', rLatest.code === 0, rLatest.stderr);
    assertTreeEqual('latest 恢复内容等于 duplicate-demo', fdup, join(s, 'restored-latest'));

    const rMissing = runCli(['restore', '--root', lib, '999', join(s, 'nope')]);
    check('恢复不存在版本退出码 4', rMissing.code === 4);
    check('错误信息列出当前可见版本', rMissing.stderr.includes('找不到版本') && rMissing.stderr.includes('#1'), rMissing.stderr.slice(0, 200));

    const rExists = runCli(['restore', '--root', lib, '1', join(s, 'restored-v1')]);
    check('恢复到已存在目录被拒绝（TARGET_EXISTS，码 4）', rExists.code === 4 && rExists.stderr.includes('已存在'), rExists.stderr.slice(0, 160));

    // dry-run GC 不删除任何东西
    const dry = runJson(['gc', '--root', lib, '--dry-run']);
    const statsBefore = runJson(['stats', '--root', lib]);
    const dry2 = runJson(['gc', '--root', lib, '--dry-run']);
    const statsAfter = runJson(['stats', '--root', lib]);
    check('gc --dry-run 报告 0 回收（本库无垃圾）', dry?.removedBlobs === 0 && dry2?.dryRun === true);
    check('dry-run 前后载荷数不变', statsBefore.accounting.blobFileCount === statsAfter.accounting.blobFileCount);
  }

  // =========================================================================
  section('场景 2 / 7：历史容量最小淘汰 + 入库峰值 + GC 回收未回收载荷');
  // =========================================================================
  {
    const s = join(WORK, 's2');
    const lib = join(s, 'lib');
    const A = join(s, 'src-v1'); // 100 B，2 份
    const B = join(s, 'src-v2'); // 120 B，2 份，与 A 不相交
    const C = join(s, 'src-v3'); // 120 B，1 份
    const D = join(s, 'src-v4'); // 140 B，1 份（自身 ≤ 150）
    const E = join(s, 'src-v5-big'); // 400 B（自身 > 150）
    makeTree(A, [['a.bin', 50, 1], ['b.bin', 50, 2]]);
    makeTree(B, [['c.bin', 60, 3], ['d.bin', 60, 4]]);
    makeTree(C, [['e.bin', 120, 5]]);
    makeTree(D, [['f.bin', 140, 6]]);
    makeTree(E, [['g.bin', 400, 7]]);

    const init = runCli(['init', '--root', lib, '--history-capacity', '150', '--ingest-peak', '600']);
    check('init 容量 150B/600B', init.code === 0, init.stderr);

    const r1 = runJson(['save', '--root', lib, A, '-m', 'A']);
    check('A(#1) 保存，去重 100B', r1?.seq === 1 && r1.dedupBytesAfter === 100 && r1.contentBytesAfter === 100, JSON.stringify(r1).slice(0, 200));

    const r2 = runJson(['save', '--root', lib, B, '-m', 'B']);
    check('B(#2) 保存触发淘汰：仅淘汰最旧 #1（最少版本）',
      r2?.seq === 2 && Array.isArray(r2.evicted) && r2.evicted.length === 1 && r2.evicted[0].seq === 1 && r2.dedupBytesAfter === 120,
      JSON.stringify(r2?.evicted));
    let st = runJson(['stats', '--root', lib]).accounting;
    check('淘汰后历史占用 120B；#1 载荷 100B 成为未回收垃圾（2 份）',
      st.historyUsed === 120 && st.garbageBytes === 100 && st.garbageBlobCount === 2 && st.contentTotal === 220,
      JSON.stringify({ h: st.historyUsed, g: st.garbageBytes, gn: st.garbageBlobCount, c: st.contentTotal }));

    const r3 = runJson(['save', '--root', lib, C, '-m', 'C']);
    check('C(#3) 保存淘汰 #2，去重 120B', r3?.evicted?.map((e: any) => e.seq).join() === '2' && r3.dedupBytesAfter === 120);
    st = runJson(['stats', '--root', lib]).accounting;
    check('此时物理内容 340B = 可见 C(120) + 已淘汰未回收 A/B(220)',
      st.contentTotal === 340 && st.garbageBytes === 220 && st.garbageBlobCount === 4,
      `content=${st.contentTotal} garbage=${st.garbageBytes}/${st.garbageBlobCount}`);

    // dry-run 在有垃圾时只统计
    const dry = runJson(['gc', '--root', lib, '--dry-run']);
    check('gc --dry-run 预演回收 4 份 / 220B', dry?.removedBlobs === 4 && dry.removedBlobBytes === 220 && dry.dryRun === true);
    st = runJson(['stats', '--root', lib]).accounting;
    check('dry-run 不实际删除（内容仍 340B）', st.contentTotal === 340);

    // 入库峰值：340 + 400 = 740 > 600 → 失败，旧版本全保留，暂存清理
    const peakErr = runJsonExpectError(['save', '--root', lib, E, '-m', 'big'], 2, 'PEAK_EXCEEDED');
    check('峰值报错明细给出 projected=740 / peak=600 / incoming=400',
      peakErr?.details?.projectedBytes === 740 && peakErr.details.ingestPeak === 600 && peakErr.details.incomingBytes === 400,
      JSON.stringify(peakErr?.details));
    const listAfterPeak = runJson(['list', '--root', lib]);
    check('峰值失败后可见版本仍是 [#3]，原有版本全部保留',
      JSON.stringify(listAfterPeak.versions.map((v: any) => v.seq)) === '[3]');
    check('失败后无残留暂存文件', countFiles(join(lib, 'staging')) === 0, `staging files=${countFiles(join(lib, 'staging'))}`);
    st = runJson(['stats', '--root', lib]).accounting;
    check('失败后内容区字节不变（340B）', st.contentTotal === 340);

    // GC 回收已淘汰未回收载荷
    const gc1 = runJson(['gc', '--root', lib]);
    check('GC 回收 4 份 / 220B', gc1?.removedBlobs === 4 && gc1.removedBlobBytes === 220, JSON.stringify(gc1));
    st = runJson(['stats', '--root', lib]).accounting;
    check('GC 后只剩可见 C：内容 120B、垃圾 0', st.contentTotal === 120 && st.garbageBytes === 0);

    // 峰值放行后，400B 新版本又被历史容量拒绝（自身 > 150），且不留下新载荷
    const histErr = runJsonExpectError(['save', '--root', lib, E, '-m', 'big'], 2, 'HISTORY_EXCEEDED');
    check('历史容量错误明细 newVersionBytes=400', histErr?.details?.newVersionBytes === 400);
    const listAfterHist = runJson(['list', '--root', lib]);
    check('历史容量失败后仍只有 [#3]', JSON.stringify(listAfterHist.versions.map((v: any) => v.seq)) === '[3]');
    check('历史规划失败发生在提升前：内容区仍 120B、无暂存',
      runJson(['stats', '--root', lib]).accounting.contentTotal === 120 && countFiles(join(lib, 'staging')) === 0);

    // 140B 的 D 可存：120+140>150 → 淘汰 #3，D 自身 140≤150，恰好淘汰 1 个
    const r4 = runJson(['save', '--root', lib, D, '-m', 'D']);
    check('D(#4) 保存成功并最小淘汰 #3', r4?.seq === 4 && r4.evicted?.map((e: any) => e.seq).join() === '3' && r4.dedupBytesAfter === 140,
      JSON.stringify(r4?.evicted));
    st = runJson(['stats', '--root', lib]).accounting;
    check('提交后物理 260B（D 140 + 被淘汰 C 120 待回收），全程 ≤ 峰值 600',
      st.contentTotal === 260 && st.garbageBytes === 120 && st.historyUsed === 140);
    const gc2 = runJson(['gc', '--root', lib]);
    check('GC 回收 C 的 1 份 / 120B', gc2?.removedBlobs === 1 && gc2.removedBlobBytes === 120);
    st = runJson(['stats', '--root', lib]).accounting;
    check('GC 后内容区 = 历史去重 = 140B', st.contentTotal === 140 && st.historyUsed === 140);

    // ---- 最小淘汰数量 + 跨版本共享使淘汰不减少字节的微场景 ----
    const lib2 = join(s, 'lib-min');
    const P = join(s, 'p-v1');
    const Q = join(s, 'q-v2');
    makeTree(P, [['x-shared.bin', 100, 11], ['y-unique.bin', 100, 12]]);
    mkdirSync(Q, { recursive: true });
    writeFileSync(join(Q, 'x-shared.bin'), readFileSync(join(P, 'x-shared.bin')));
    writeFileSync(join(Q, 'z-new.bin'), sizedBytes(13, 100));
    runCli(['init', '--root', lib2, '--history-capacity', '200', '--ingest-peak', '100000']);
    const p1 = runJson(['save', '--root', lib2, P, '-m', 'P']);
    check('微场景 P(#1) 去重 200B 恰好等于容量', p1.dedupBytesAfter === 200);
    const p2 = runJson(['save', '--root', lib2, Q, '-m', 'Q']);
    check('Q 保存：并集 300>200，仅淘汰最旧 #1 即满足（Q 去重 200）',
      p2.evicted?.length === 1 && p2.evicted[0].seq === 1 && p2.dedupBytesAfter === 200 && p2.reusedBlobs === 1 && p2.newBlobs === 1,
      JSON.stringify({ ev: p2.evicted, reused: p2.reusedBlobs, new: p2.newBlobs }));
    st = runJson(['stats', '--root', lib2]).accounting;
    check('淘汰 #1 后仅其独有 Y(100B) 成为垃圾；共享 X 仍被 #2 引用',
      st.garbageBytes === 100 && st.garbageBlobCount === 1 && st.liveBlobBytes === 200,
      JSON.stringify({ g: st.garbageBytes, gn: st.garbageBlobCount, live: st.liveBlobBytes }));
    const gcM = runJson(['gc', '--root', lib2]);
    check('微场景 GC 只删 Y 一份，保留 X/Z', gcM.removedBlobs === 1 && gcM.removedBlobBytes === 100 && gcM.keptRootedBlobs === 2);
  }

  // =========================================================================
  section('场景 3 / 7：多进程并发 —— 暂停的恢复固定已淘汰版本，保存/GC 并行');
  // =========================================================================
  {
    const s = join(WORK, 's3');
    const lib = join(s, 'lib');
    const V1 = join(s, 'v1-old'); // 80B 两份
    const V2 = join(s, 'v2-new'); // 90B 一份
    const V3 = join(s, 'v3-latest'); // 50B 一份
    const barrier = join(s, 'release.barrier');
    const heldTarget = join(s, 'restored-held-v1');
    const retryTarget = join(s, 'restored-evicted-retry');
    const latestTarget = join(s, 'restored-latest');
    makeTree(V1, [['p.bin', 40, 21], ['q.bin', 40, 22]]);
    makeTree(V2, [['r.bin', 90, 23]]);
    makeTree(V3, [['s.bin', 50, 24]]);
    rmSync(barrier, { force: true });

    runCli(['init', '--root', lib, '--history-capacity', '130', '--ingest-peak', '1000000']);
    const h1 = runJson(['save', '--root', lib, V1, '-m', 'v1 旧版']);
    check('并发场景：v1(#1) 已保存', h1.seq === 1);

    // 启动一个“暂停在读取前”的恢复进程（独立进程，持有 restore 租约）
    const held = startCli([
      'restore', '--root', lib, '1', heldTarget,
      '--hold-ms', '60000', '--hold-barrier', barrier, '--json',
    ]);

    const leaseSeen = await waitFor(() => {
      const leases = runJson(['leases', '--root', lib])?.leases ?? [];
      return leases.some((l: any) => l.kind === 'restore' && l.versionSeq === 1 && l.pidAlive === true);
    }, 10_000);
    check('暂停恢复已建立租约并固定 #1（PID 存活）', leaseSeen);

    // 暂停期间：另一个进程保存 v2，使 #1 被历史容量淘汰
    const h2 = runJson(['save', '--root', lib, V2, '-m', 'v2 新内容']);
    check('恢复暂停期间保存 v2 成功，#1 被淘汰（原子生效）',
      h2.seq === 2 && h2.evicted?.map((e: any) => e.seq).join() === '1');
    const listNow = runJson(['list', '--root', lib]);
    check('其他进程此刻只看到 [#2]（新版本与淘汰同时生效）',
      JSON.stringify(listNow.versions.map((v: any) => v.seq)) === '[2]');

    // 暂停期间 GC：#1 载荷被租约根保护，不能删；此时无其他垃圾
    const gcWhileHeld1 = runJson(['gc', '--root', lib]);
    check('暂停期间 GC 完成且不删除被租约固定的 #1 载荷（0 回收）',
      gcWhileHeld1.removedBlobs === 0 && gcWhileHeld1.removedBlobBytes === 0 && gcWhileHeld1.keptRootedBlobs === 3,
      JSON.stringify(gcWhileHeld1));
    const v1Hashes = walkRelative(V1).map((rel) => sha256File(join(V1, rel)));
    check('#1 的两份载荷仍在磁盘（租约保护）', v1Hashes.every((h) => existsSync(blobFilePath(lib, h))));

    // 暂停期间再保存 v3：#2 被淘汰
    const h3 = runJson(['save', '--root', lib, V3, '-m', 'v3 最新']);
    check('恢复暂停期间再保存 v3 成功，#2 被淘汰', h3.seq === 3 && h3.evicted?.map((e: any) => e.seq).join() === '2');

    // 暂停期间再 GC：#2 的 90B 可回收；#1 的 80B 仍被 pinned
    const gcWhileHeld2 = runJson(['gc', '--root', lib]);
    check('暂停期间 GC 回收已无主的 #2 载荷 1 份/90B，保留 pinned 的 #1',
      gcWhileHeld2.removedBlobs === 1 && gcWhileHeld2.removedBlobBytes === 90, JSON.stringify(gcWhileHeld2));
    check('#1 载荷在第二次 GC 后仍存在', v1Hashes.every((h) => existsSync(blobFilePath(lib, h))));
    const rHash2 = sha256File(join(V2, 'r.bin'));
    check('#2 载荷已被本次 GC 删除', !existsSync(blobFilePath(lib, rHash2)));

    // 放行暂停的恢复，等待其读完已淘汰的 #1 并发布
    writeFileSync(barrier, 'release\n');
    const heldExit = await waitChildClose(held, 20_000);
    const heldOut = held.output();
    check('暂停恢复进程正常退出（code 0）', heldExit.code === 0 && heldExit.signal === null,
      `exit=${heldExit.code} signal=${heldExit.signal}\n${heldOut.slice(-500)}`);
    let heldJson: any = null;
    try { heldJson = parseJsonLoose(heldOut); } catch (err) { check('暂停恢复输出可解析为 JSON', false, failDetail(err)); }
    check('已开始的恢复按租约读完被淘汰的 #1 并报告 seq=1', heldJson?.ok === true && heldJson.seq === 1 && heldJson.target === resolve(heldTarget),
      heldOut.slice(-300));
    assertTreeEqual('暂停恢复输出与 v1 源树字节一致（淘汰不影响已开始恢复）', V1, heldTarget);
    const s3Parent = dirname(heldTarget);
    const leftoverTmps = readdirSync(s3Parent).filter((n) => n.startsWith(`.${basename(heldTarget)}.restore-`));
    check('恢复临时目录已清理，目标目录已原子发布', leftoverTmps.length === 0 && existsSync(heldTarget), `leftover=${leftoverTmps.join(',')}`);

    // 新发起的恢复按当前列表：#1 已不在列表 → 拒绝
    const retry = runCli(['restore', '--root', lib, '1', retryTarget]);
    check('恢复结束后新发起的 #1 恢复被拒绝（码 4）', retry.code === 4 && retry.stderr.includes('找不到版本'), retry.stderr.slice(0, 200));
    check('被拒绝的恢复没有创建目标目录', !existsSync(retryTarget));

    // 租约释放后 GC 回收 #1 的 80B
    const gcAfter = runJson(['gc', '--root', lib]);
    check('恢复完成后 GC 回收 #1 的 2 份/80B', gcAfter.removedBlobs === 2 && gcAfter.removedBlobBytes === 80, JSON.stringify(gcAfter));
    check('#1 载荷现已删除', v1Hashes.every((h) => !existsSync(blobFilePath(lib, h))));

    // 当前最新版本 #3 仍可正常恢复
    const rLatest3 = runCli(['restore', '--root', lib, 'latest', latestTarget]);
    check('当前最新 #3 可恢复', rLatest3.code === 0, rLatest3.stderr);
    assertTreeEqual('最新恢复内容等于 v3 源树', V3, latestTarget);
  }

  // =========================================================================
  section('场景 4 / 7：损坏内容 —— 受影响文件报告 · 目标不发布 · 自愈 · 其他版本可恢复');
  // =========================================================================
  {
    const s = join(WORK, 's4');
    const lib = join(s, 'lib');
    const T1 = join(s, 'v1');
    const T2 = join(s, 'v2');
    const Heal = join(s, 'heal');
    const targetBad = join(s, 'target-bad');
    const targetGood = join(s, 'target-good');
    const targetRepaired = join(s, 'target-repaired');

    makeTree(T1, [['bad/frame.bin', 120, 32], ['good/a.bin', 100, 31], ['other/b.bin', 70, 33]]);
    mkdirSync(join(T2, 'other'), { recursive: true });
    mkdirSync(join(T2, 'fresh'), { recursive: true });
    writeFileSync(join(T2, 'other', 'b.bin'), readFileSync(join(T1, 'other', 'b.bin')));
    writeFileSync(join(T2, 'fresh', 'c.bin'), sizedBytes(34, 40));
    mkdirSync(join(Heal, 'healed'), { recursive: true });
    writeFileSync(join(Heal, 'healed', 'frame.bin'), readFileSync(join(T1, 'bad', 'frame.bin')));

    runCli(['init', '--root', lib, '--history-capacity', '1GiB', '--ingest-peak', '1GiB']);
    const t1 = runJson(['save', '--root', lib, T1, '-m', 'v1 含损坏风险素材']);
    const t2 = runJson(['save', '--root', lib, T2, '-m', 'v2 完好版本']);
    check('损坏场景：v1/v2 保存成功，v2 复用共享 b.bin', t1.seq === 1 && t2.seq === 2 && t2.reusedBlobs === 1);

    const badHash = sha256File(join(T1, 'bad', 'frame.bin'));
    const badBlob = blobFilePath(lib, badHash);
    check('待损坏载荷存在于内容库', existsSync(badBlob));

    // 位翻转损坏（保持字节数，制造哈希不匹配）
    const corruptBuf = readFileSync(badBlob);
    corruptBuf[20] = (corruptBuf[20] ?? 0) ^ 0xff;
    writeFileSync(badBlob, corruptBuf);

    const checkRes = runCli(['check', '--root', lib, '--json']);
    check('check 对损坏返回退出码 3', checkRes.code === 3, `code=${checkRes.code} stderr=${checkRes.stderr.slice(0,200)}`);
    const checkJson = JSON.parse(checkRes.stdout);
    check('check 报告至少 1 个载荷哈希问题', checkJson.ok === false && checkJson.corrupt.length >= 1 && checkJson.corrupt.some((c: any) => c.kind === 'blob'),
      JSON.stringify(checkJson.corrupt).slice(0, 300));

    // 恢复含损坏的 #1：报告受影响文件，目标不发布
    const badRestore = runJsonExpectError(['restore', '--root', lib, '1', targetBad], 3, 'CORRUPT_CONTENT');
    const corruptFiles = badRestore?.details?.corrupt ?? [];
    check('损坏恢复精确报告受影响路径 bad/frame.bin',
      corruptFiles.length === 1 && corruptFiles[0].path === 'bad/frame.bin' && corruptFiles[0].reason === 'hash-mismatch',
      JSON.stringify(corruptFiles));
    check('损坏时目标目录保持未发布', !existsSync(targetBad));
    const badParent = dirname(targetBad);
    const tmpLeft = readdirSync(badParent).filter((n) => n.startsWith(`.${basename(targetBad)}.restore-`));
    check('损坏恢复的临时目录已清理', tmpLeft.length === 0);

    // 其他完好版本仍可恢复
    const goodRestore = runCli(['restore', '--root', lib, '2', targetGood]);
    check('完好版本 #2 恢复退出码 0', goodRestore.code === 0, `${goodRestore.stdout}\n${goodRestore.stderr}`);
    assertTreeEqual('完好版本 #2 恢复字节一致', T2, targetGood);

    // 保存复用内容前校验：新保存带来同一内容的完好源字节，应检测到损坏并修复
    const healSave = runJson(['save', '--root', lib, Heal, '-m', '用源素材修复损坏载荷']);
    check('保存自愈：检测到既有载荷损坏并替换（repairedBlobs=1）',
      healSave?.repairedBlobs === 1 && healSave.newBlobs === 0, JSON.stringify(healSave));
    const checkAfter = runCli(['check', '--root', lib, '--json']);
    check('修复后 check 全部通过（退出码 0）', checkAfter.code === 0 && JSON.parse(checkAfter.stdout).ok === true, checkAfter.stdout.slice(0, 200));

    const repairedRestore = runCli(['restore', '--root', lib, '1', targetRepaired]);
    check('修复后 #1 可恢复（退出码 0）', repairedRestore.code === 0, `${repairedRestore.stdout}\n${repairedRestore.stderr}`);
    assertTreeEqual('修复后 #1 全部文件字节与原源树一致', T1, targetRepaired);
  }

  // =========================================================================
  section('场景 5 / 7：强制终止（kill -9）后重开只见完整提交，残留可回收、锁可接管');
  // =========================================================================
  {
    // ---- 5a：提交前崩溃：新版本不可见，已提升的孤儿载荷与死租约由 GC 回收 ----
    const s = join(WORK, 's5');
    const lib = join(s, 'lib');
    const V1 = join(s, 'v1');
    const V2 = join(s, 'v2');
    const V3 = join(s, 'v3-crash');
    makeTree(V1, [['a.bin', 30, 41]]);
    makeTree(V2, [['b.bin', 30, 42]]);
    makeTree(V3, [['c.bin', 30, 43], ['d.bin', 30, 44]]);
    runCli(['init', '--root', lib, '--history-capacity', '1GiB', '--ingest-peak', '1GiB']);
    runJson(['save', '--root', lib, V1, '-m', 'v1']);
    runJson(['save', '--root', lib, V2, '-m', 'v2']);

    const crash = runCli(['save', '--root', lib, V3, '-m', '崩溃的 v3', '--fault', 'crash-before-commit'], 15_000);
    check('故障注入进程被 SIGKILL 终止', crash.signal === 'SIGKILL', `code=${crash.code} signal=${crash.signal}`);

    const listAfterCrash = runJson(['list', '--root', lib]);
    check('重开库 list 只见完整提交 [#1,#2]，崩溃的 v3 不可见',
      JSON.stringify(listAfterCrash.versions.map((v: any) => v.seq)) === '[1,2]');
    const leasesAfterCrash = runJson(['leases', '--root', lib]);
    check('死租约仍可被观察到且 pidAlive=false（等待 GC  reap）',
      leasesAfterCrash.leases.length === 1 && leasesAfterCrash.leases[0].kind === 'save' && leasesAfterCrash.leases[0].pidAlive === false,
      JSON.stringify(leasesAfterCrash.leases));
    check('崩溃残留的 save.lock 存在', existsSync(join(lib, 'locks', 'save.lock')));

    const gcCrash = runJson(['gc', '--root', lib]);
    check('GC 回收死租约 + 2 份孤儿载荷（60B）+ 空暂存目录',
      gcCrash.reapedDeadLeases === 1 && gcCrash.removedBlobs === 2 && gcCrash.removedBlobBytes === 60 && gcCrash.removedStagingItems >= 1,
      JSON.stringify(gcCrash));
    const leasesAfterGc = runJson(['leases', '--root', lib]);
    check('GC 后租约列表为空', leasesAfterGc.leases.length === 0);

    const restoreV2 = runCli(['restore', '--root', lib, '2', join(s, 'r-v2')]);
    check('崩溃后完好版本 #2 仍可恢复', restoreV2.code === 0, restoreV2.stderr);
    assertTreeEqual('崩溃后 #2 恢复一致', V2, join(s, 'r-v2'));

    // 死 save.lock 必须能被下一次保存接管
    const retrySave = runJson(['save', '--root', lib, V3, '-m', '崩溃后重新保存 v3']);
    check('死锁被接管，重新保存 V3 成功为 #3（载荷重新落盘 2 份）',
      retrySave?.seq === 3 && retrySave.newBlobs === 2, JSON.stringify(retrySave));
    const listFinal = runJson(['list', '--root', lib]);
    check('最终版本列表 [#1,#2,#3]', JSON.stringify(listFinal.versions.map((v: any) => v.seq)) === '[1,2,3]');

    // ---- 5b：暂存中途崩溃：暂存文件残留并计入过峰值账，GC 清暂存 ----
    const s2 = join(WORK, 's5b');
    const lib2 = join(s2, 'lib');
    const W1 = join(s2, 'w1');
    const WCrash = join(s2, 'w-crash');
    makeTree(W1, [['only.bin', 20, 51]]);
    makeTree(WCrash, [['f1.bin', 40, 52], ['f2.bin', 40, 53]]);
    runCli(['init', '--root', lib2, '--history-capacity', '1GiB', '--ingest-peak', '1GiB']);
    runJson(['save', '--root', lib2, W1, '-m', 'w1']);

    const crash2 = runCli(['save', '--root', lib2, WCrash, '--fault', 'crash-mid-stage'], 15_000);
    check('暂存中途故障进程被 SIGKILL', crash2.signal === 'SIGKILL', `code=${crash2.code} signal=${crash2.signal}`);
    const stagingBytes = totalFileBytes(join(lib2, 'staging'));
    const stagingCount = countFiles(join(lib2, 'staging'));
    check('崩溃留下已落盘暂存副本（≥40B、≥1 文件）', stagingCount >= 1 && stagingBytes >= 40, `files=${stagingCount} bytes=${stagingBytes}`);
    const listCrash2 = runJson(['list', '--root', lib2]);
    check('暂存崩溃后只有 [#1]', JSON.stringify(listCrash2.versions.map((v: any) => v.seq)) === '[1]');

    const gcStaging = runJson(['gc', '--root', lib2]);
    check('GC 回收崩溃暂存（≥1 项 / ≥40B）并 reap 死租约',
      gcStaging.removedStagingItems >= 1 && gcStaging.removedStagingBytes >= 40 && gcStaging.reapedDeadLeases === 1,
      JSON.stringify(gcStaging));
    check('GC 后 staging 为空', countFiles(join(lib2, 'staging')) === 0);

    const normalAfter = runJson(['save', '--root', lib2, WCrash, '-m', '崩溃后正常保存']);
    check('锁接管后正常保存崩溃树成功为 #2', normalAfter?.seq === 2 && normalAfter.fileCount === 2, JSON.stringify(normalAfter));
    const restoreCrashTree = runCli(['restore', '--root', lib2, '2', join(s2, 'r-crash-tree')]);
    check('重新保存的树可完整恢复', restoreCrashTree.code === 0, restoreCrashTree.stderr);
    assertTreeEqual('恢复的崩溃树与源一致', WCrash, join(s2, 'r-crash-tree'));
  }

  // =========================================================================
  // 场景 6 / 7：512×4KiB 打包载荷（≤8 卷文件）· 半版淘汰 · 暂停旧恢复读全量
  //           · 恢复后 GC 实释 1 MiB · 保留素材完整恢复 · 旧扁平库按编号兼容
  // =========================================================================
  // 场景 6/7 共用的确定性大素材：512 份两两不同、每份恰好 4096 B。
  const BIG = join(WORK, 'big');
  const BIG_OLD = join(BIG, 'old-512');
  const BIG_CONTIG = join(BIG, 'half-contig'); // 前 256 份（按排序恰好填满前 4 卷）
  const BIG_STRIDE = join(BIG, 'half-stride'); // 偶数 256 份（每卷一半存活/一半垃圾）
  const bigFiles: Array<[rel: string, size: number, seed: number]> = [];
  for (let i = 0; i < 512; i++) {
    bigFiles.push([`mat/asset_${String(i).padStart(4, '0')}.bin`, 4096, 7000 + i]);
  }
  makeTree(BIG_OLD, bigFiles);
  const bigRels = walkRelative(BIG_OLD);
  check('大素材：512 个相对路径文件，每份恰好 4096 B',
    bigRels.length === 512 && bigRels.every((r) => statSync(join(BIG_OLD, r)).size === 4096),
    `files=${bigRels.length}`);
  const bigHashes = new Set(bigRels.map((r) => sha256File(join(BIG_OLD, r))));
  check('大素材：512 份内容两两不同（512 个不同 sha256）', bigHashes.size === 512, `hashes=${bigHashes.size}`);
  const allBigRels = bigFiles.map(([rel]) => rel);
  copyTreeSubset(BIG_OLD, BIG_CONTIG, allBigRels.slice(0, 256));
  copyTreeSubset(BIG_OLD, BIG_STRIDE, allBigRels.filter((_, i) => i % 2 === 0));
  check('两个半版素材树各 256 份且与旧版同路径同字节',
    walkRelative(BIG_CONTIG).length === 256 &&
    walkRelative(BIG_STRIDE).length === 256 &&
    walkRelative(BIG_CONTIG).every((r) => sha256File(join(BIG_CONTIG, r)) === sha256File(join(BIG_OLD, r))));

  // -------------------------------------------------------------------------
  section('场景 6 / 7：512×4KiB 打包归档（正式载荷区 ≤8 文件）· 半版淘汰 · 暂停旧恢复 · GC 实释 1MiB');
  // -------------------------------------------------------------------------
  {
    const s = join(WORK, 's6');
    const lib = join(s, 'lib');
    const barrier = join(s, 'release.barrier');
    const heldTarget = join(s, 'restored-held-old');
    const retryTarget = join(s, 'restored-evicted-retry');
    const halfTarget = join(s, 'restored-half-v2');
    const v3Target = join(s, 'restored-v3');
    rmSync(barrier, { force: true });

    // 历史容量先按完整旧版 2MiB 初始化；峰值给足（紧峰值的压缩剧场在场景 7）
    const init = runCli([
      'init', '--root', lib,
      '--history-capacity', '2MiB', '--ingest-peak', '16MiB',
      '--storage', 'pack', '--pack-target', '256KiB',
    ]);
    check('场景6 init pack 布局 / 卷目标 256KiB 退出码 0', init.code === 0, init.stderr);

    const sv1 = runJson(['save', '--root', lib, BIG_OLD, '-m', '512 份 4KiB 素材旧版']);
    check('场景6 归档 #1：512 文件全部新增逻辑载荷',
      sv1?.ok === true && sv1.seq === 1 && sv1.fileCount === 512 && sv1.newBlobs === 512 && sv1.reusedBlobs === 0,
      JSON.stringify(sv1).slice(0, 240));
    check('场景6 一次保存恰好写出 8 个 pack 卷（512×4KiB / 256KiB）', sv1?.packsCreated === 8, `packsCreated=${sv1?.packsCreated}`);
    const packsAfterV1 = listPackFiles(lib);
    check('场景6 正式载荷区文件数最多 8（实测恰好 8 个 vol 文件，无扁平哈希文件）',
      packsAfterV1.length === 8 && countFiles(join(lib, 'blobs')) === 8,
      `packs=${packsAfterV1.length} blobsFiles=${countFiles(join(lib, 'blobs'))}: ${packsAfterV1.join(',')}`);
    let st = runJson(['stats', '--root', lib]).accounting;
    check('场景6 容量账：8 卷物理在账、卷内逻辑载荷恰 2 MiB、历史占用 2 MiB',
      st.packFileCount === 8 && st.packPayloadBytes === 2 * 1024 * 1024 && st.historyUsed === 2 * 1024 * 1024 &&
      st.contentTotal === st.packBytesOnDisk && st.garbageBytes === 0,
      JSON.stringify({ pf: st.packFileCount, pp: st.packPayloadBytes, h: st.historyUsed, c: st.contentTotal }));

    // 治理策略收紧：历史容量降到 1MiB（只保留一半）；在线 config 沿用原有容量规则
    const cfgH = runJson(['config', '--root', lib, '--history-capacity', '1MiB']);
    check('场景6 在线收紧 historyCapacity=1MiB', cfgH?.ok === true && cfgH.config.historyCapacity === 1024 * 1024, JSON.stringify(cfgH));

    // 启动暂停在读取前的旧版 #1 恢复（独立进程 + restore 租约固定全部 512 哈希）
    const held = startCli([
      'restore', '--root', lib, '1', heldTarget,
      '--hold-ms', '60000', '--hold-barrier', barrier, '--json',
    ]);
    const leaseSeen = await waitForRestoreLease(lib, 1, 512);
    check('场景6 暂停的旧版恢复已建租约并固定 #1 的 512 份载荷', leaseSeen);

    // 暂停期间保存“保留一半”的新版：并集 2MiB > 1MiB → 最小淘汰最旧 #1；半版自身恰 1MiB
    const sv2 = runJson(['save', '--root', lib, BIG_CONTIG, '-m', '新版只保留前半 256 份']);
    check('场景6 半版 #2 保存成功：复用 256 份卷载荷（复用前逐份哈希校验）、0 新增、淘汰 #1',
      sv2?.seq === 2 && sv2.reusedBlobs === 256 && sv2.newBlobs === 0 &&
      Array.isArray(sv2.evicted) && sv2.evicted.length === 1 && sv2.evicted[0].seq === 1 &&
      sv2.dedupBytesAfter === 1024 * 1024,
      JSON.stringify({ reused: sv2?.reusedBlobs, new: sv2?.newBlobs, ev: sv2?.evicted, dedup: sv2?.dedupBytesAfter }));
    const listNow = runJson(['list', '--root', lib]);
    check('场景6 其他进程此刻只看到 [#2]（新版与淘汰原子生效）',
      JSON.stringify(listNow.versions.map((v: any) => v.seq)) === '[2]');

    // 暂停期间 GC：租约 + 可见版本覆盖全部卷条目 → 一个卷都不能动
    const gcHeld = runJson(['gc', '--root', lib]);
    check('场景6 暂停恢复期间 GC 不删除/压缩任何卷（8 卷全部被根保留）',
      gcHeld?.removedPacks === 0 && gcHeld?.compactedPacks === 0 && gcHeld?.keptRootedPacks === 8 &&
      gcHeld?.compaction?.status === 'none',
      JSON.stringify({ rp: gcHeld?.removedPacks, cp: gcHeld?.compactedPacks, kept: gcHeld?.keptRootedPacks, st: gcHeld?.compaction?.status }));
    check('场景6 GC 后 8 个卷仍全部在盘', listPackFiles(lib).length === 8);

    // 放行暂停的旧版恢复：按租约清单从卷中读完全部 512 份并原子发布
    writeFileSync(barrier, 'release\n');
    const heldExit = await waitChildClose(held, 30_000);
    const heldOut = held.output();
    check('场景6 暂停旧版恢复进程正常退出（code 0）', heldExit.code === 0 && heldExit.signal === null,
      `exit=${heldExit.code} signal=${heldExit.signal}\n${heldOut.slice(-500)}`);
    let heldJson: any = null;
    try { heldJson = parseJsonLoose(heldOut); } catch (err) { check('场景6 暂停恢复输出可解析 JSON', false, failDetail(err)); }
    check('场景6 已开始的旧恢复按租约读完被淘汰的 #1（seq=1，512 文件）',
      heldJson?.ok === true && heldJson.seq === 1 && heldJson.fileCount === 512 && heldJson.bytes === 512 * 4096,
      heldOut.slice(-300));
    assertTreeEqual('场景6 暂停的旧版恢复与 512 份原素材按原路径/原字节完全一致', BIG_OLD, heldTarget);

    // 新发起的恢复只按当前版本列表：#1 已淘汰 → 码 4，且不创建目标
    const retry = runCli(['restore', '--root', lib, '1', retryTarget]);
    check('场景6 恢复结束后新发起的 #1 恢复被拒绝（码 4）',
      retry.code === 4 && retry.stderr.includes('找不到版本'), retry.stderr.slice(0, 200));
    check('场景6 被拒绝的恢复未创建目标目录', !existsSync(retryTarget));

    // 旧恢复租约释放后 GC：前 4 卷全是 #2 存活条目，后 4 卷整卷无主 → 实释额外 1 MiB 载荷
    const beforeGc6 = runJson(['stats', '--root', lib]).accounting;
    const gc6 = runJson(['gc', '--root', lib]);
    check('场景6 GC 整卷删除 4 个无主卷并回收逻辑载荷恰好 1 MiB',
      gc6?.removedPacks === 4 && gc6?.removedPackPayloadBytes === 1024 * 1024 && gc6?.compactedPacks === 0 &&
      gc6?.compaction?.status === 'completed' && gc6?.compaction?.cumulativeReclaimedBytes === 1024 * 1024,
      JSON.stringify({ rp: gc6?.removedPacks, rpb: gc6?.removedPackPayloadBytes, cp: gc6?.compactedPacks, c: gc6?.compaction }));
    st = runJson(['stats', '--root', lib]).accounting;
    check('场景6 GC 实际释放 ≥1 MiB 物理载荷（内容区字节差与删卷字节一致）',
      beforeGc6.contentTotal - st.contentTotal === gc6.removedPackBytes &&
      beforeGc6.contentTotal - st.contentTotal >= 1024 * 1024,
      `before=${beforeGc6.contentTotal} after=${st.contentTotal} removedPackBytes=${gc6.removedPackBytes}`);
    check('场景6 GC 后只剩前 4 卷 vol-000001..000004、逻辑载荷 1MiB、垃圾 0',
      JSON.stringify(listPackFiles(lib)) === JSON.stringify([
        'vol-000001.pack', 'vol-000002.pack', 'vol-000003.pack', 'vol-000004.pack',
      ]) &&
      st.packFileCount === 4 && st.packPayloadBytes === 1024 * 1024 && st.garbageBytes === 0 &&
      st.liveBlobBytes === 1024 * 1024 && st.historyUsed === 1024 * 1024,
      `packs=${listPackFiles(lib).join(',')} stats=${JSON.stringify({ pf: st.packFileCount, pp: st.packPayloadBytes, g: st.garbageBytes, live: st.liveBlobBytes })}`);

    // 保留的半版素材仍可按版本号完整恢复
    const rHalf = runCli(['restore', '--root', lib, '2', halfTarget]);
    check('场景6 保留的当前 #2 可恢复（码 0）', rHalf.code === 0, `${rHalf.stdout}\n${rHalf.stderr}`);
    assertTreeEqual('场景6 GC 后保留的 256 份素材按原路径/字节完整恢复', BIG_CONTIG, halfTarget);

    // 再次保存同一半版：全部命中卷内既有载荷，复用前校验通过，0 新增、不淘汰
    const sv3 = runJson(['save', '--root', lib, BIG_CONTIG, '-m', '重复归档半版（验证卷复用校验）']);
    check('场景6 重复保存半版：256 份全部复用（含复用前哈希校验）、0 新增、无淘汰',
      sv3?.seq === 3 && sv3.reusedBlobs === 256 && sv3.newBlobs === 0 && sv3.evicted.length === 0,
      JSON.stringify({ seq: sv3?.seq, reused: sv3?.reusedBlobs, new: sv3?.newBlobs, ev: sv3?.evicted }));
    const rV3 = runCli(['restore', '--root', lib, '3', v3Target]);
    check('场景6 新版本 #3 按编号恢复成功', rV3.code === 0, rV3.stderr);
    assertTreeEqual('场景6 #3 恢复内容与半版源树逐字节一致', BIG_CONTIG, v3Target);

    const check6 = runCli(['check', '--root', lib, '--json']);
    const check6Json = JSON.parse(check6.stdout);
    check('场景6 pack 库 check 全部通过（退出码 0，256 卷条目哈希一致）',
      check6.code === 0 && check6Json.ok === true && check6Json.packEntriesChecked === 256 && check6Json.corrupt.length === 0,
      check6.stdout.slice(0, 300));
  }

  // -------------------------------------------------------------------------
  section('场景 7 / 7：256KiB 峰值余量下的增量压缩 · 新旧副本同计上限 · kill -9 后续跑累计释放 1MiB · 旧库兼容');
  // -------------------------------------------------------------------------
  {
    const s = join(WORK, 's7');
    const lib = join(s, 'lib');
    const journalFile = join(lib, 'gc', 'compaction-journal.json');
    const reopenedTarget = join(s, 'reopened-v2');
    const finalTarget = join(s, 'final-v2');

    runCli(['init', '--root', lib,
      '--history-capacity', '2MiB', '--ingest-peak', '16MiB',
      '--storage', 'pack', '--pack-target', '256KiB']);
    const sv1 = runJson(['save', '--root', lib, BIG_OLD, '-m', '512 份交错半版旧库']);
    check('场景7 初始归档 #1：512 新增 / 8 卷', sv1?.seq === 1 && sv1.newBlobs === 512 && sv1.packsCreated === 8, JSON.stringify(sv1).slice(0, 200));
    check('场景7 初始正式载荷区恰 8 个卷', listPackFiles(lib).length === 8);

    runJson(['config', '--root', lib, '--history-capacity', '1MiB']);
    const sv2 = runJson(['save', '--root', lib, BIG_STRIDE, '-m', '新版保留偶数 256 份（每卷半活半垃圾）']);
    check('场景7 交错半版 #2：复用 256、淘汰 #1；8 个卷每个含 32 存活 + 32 垃圾',
      sv2?.seq === 2 && sv2.reusedBlobs === 256 && sv2.newBlobs === 0 && sv2.evicted?.[0]?.seq === 1 &&
      sv2.dedupBytesAfter === 1024 * 1024,
      JSON.stringify({ reused: sv2?.reusedBlobs, ev: sv2?.evicted }));
    check('场景7 当前可见版本仅 [#2]',
      JSON.stringify(runJson(['list', '--root', lib]).versions.map((v: any) => v.seq)) === '[2]');

    // 回收开始时把峰值精确设为“当前内容区 + 256 KiB 余量”
    const c0 = runJson(['stats', '--root', lib]).accounting.contentTotal;
    const peakAtGcStart = c0 + 256 * 1024;
    runJson(['config', '--root', lib, '--ingest-peak', String(peakAtGcStart)]);
    const stPeak = runJson(['stats', '--root', lib]).accounting;
    check('场景7 GC 开始时峰值余量恰为 256 KiB',
      stPeak.ingestPeak === peakAtGcStart && stPeak.peakRemaining === 256 * 1024,
      JSON.stringify({ peak: stPeak.ingestPeak, remaining: stPeak.peakRemaining, c0 }));

    // dry-run 计划：8 个混合卷压缩作业；投影必须把旧卷 + 新卷副本同时计入且不越峰
    const blobsBytesBeforeDry = totalFileBytes(join(lib, 'blobs'));
    const dry = runJson(['gc', '--root', lib, '--dry-run']);
    const dc = dry?.compaction;
    check('场景7 dry-run 规划 8 个 compact 作业、0 个整卷删除、计划回收 1 MiB',
      dry?.dryRun === true && dc?.status === 'planned' && dc?.jobsTotal === 8 && dc?.compactJobs === 8 &&
      dc?.deleteJobs === 0 && dc?.totalReclaimPayloadBytes === 1024 * 1024,
      JSON.stringify(dc ? { st: dc.status, total: dc.jobsTotal, cmp: dc.compactJobs, reclaim: dc.totalReclaimPayloadBytes } : dry));
    const j0 = dc?.jobs?.[0];
    check('场景7 首个搬运作业搬运 32×4KiB=128KiB 存活数据，新卷物理字节略大于此',
      j0?.kind === 'compact-pack' && j0.liveEntryBytes === 131072 && j0.newPackBytes > 131072 && j0.newPackBytes < 131072 + 8192,
      JSON.stringify(j0));
    check('场景7 搬运峰值投影 = 当前内容（含旧卷）+ 新卷副本，且全程 ≤ 峰值上限',
      j0?.projectedContentBytes === c0 + j0?.newPackBytes && dc.maxProjectedContent <= peakAtGcStart &&
      dc.maxProjectedContent > c0,
      `j0proj=${j0?.projectedContentBytes} c0=${c0} new=${j0?.newPackBytes} max=${dc.maxProjectedContent} peak=${peakAtGcStart}`);
    check('场景7 dry-run 不改动磁盘：仍 8 卷、blobs 字节不变',
      listPackFiles(lib).length === 8 && totalFileBytes(join(lib, 'blobs')) === blobsBytesBeforeDry,
      `before=${blobsBytesBeforeDry} after=${totalFileBytes(join(lib, 'blobs'))}`);

    // 正式 GC：完成 3 个卷作业后被强杀（检查点已落日志）
    const killGc = runCli([
      'gc', '--root', lib,
      '--fault', 'crash-mid-compact', '--fault-after-jobs', '3', '--json',
    ], 30_000);
    check('场景7 压缩 GC 在第 3 个作业后被 SIGKILL', killGc.signal === 'SIGKILL',
      `code=${killGc.code} signal=${killGc.signal} stderr=${killGc.stderr.slice(0, 200)}`);
    check('场景7 强杀后压缩日志存在且记录 3 个已完成作业 / 累计回收 384 KiB',
      existsSync(journalFile), `journal=${journalFile}`);
    const journalKilled = readJsonFile(journalFile);
    check('场景7 日志状态 running：3 done / 5 pending，累计逻辑回收 3×128KiB=384KiB',
      journalKilled.status === 'running' &&
      journalKilled.jobs.filter((j: any) => j.state === 'done').length === 3 &&
      journalKilled.jobs.filter((j: any) => j.state === 'pending').length === 5 &&
      journalKilled.cumulativeReclaimPayloadBytes === 3 * 131072,
      JSON.stringify({ st: journalKilled.status, done: journalKilled.jobs.map((j: any) => j.state), cum: journalKilled.cumulativeReclaimPayloadBytes }));
    const packsKilled = listPackFiles(lib);
    check('场景7 强杀后旧 vol-000001..000003 已删、新卷 vol-000009..000011 已落盘，其余 5 旧卷在位（共 8 卷）',
      packsKilled.length === 8 &&
      !packsKilled.includes('vol-000001.pack') && !packsKilled.includes('vol-000002.pack') && !packsKilled.includes('vol-000003.pack') &&
      ['vol-000009.pack', 'vol-000010.pack', 'vol-000011.pack'].every((n) => packsKilled.includes(n)) &&
      ['vol-000004.pack', 'vol-000005.pack', 'vol-000006.pack', 'vol-000007.pack', 'vol-000008.pack'].every((n) => packsKilled.includes(n)),
      packsKilled.join(','));

    // 重开：死 meta 锁按 PID 接管，可见版本仍只有 #2，且可直接按原编号恢复（跨新旧卷位置）
    const listReopen = runJson(['list', '--root', lib]);
    check('场景7 重开后 list 正常且只见完整提交 [#2]（死锁被接管）',
      JSON.stringify(listReopen.versions.map((v: any) => v.seq)) === '[2]');
    const rReopen = runCli(['restore', '--root', lib, '2', reopenedTarget]);
    check('场景7 强杀重开后可见版本 #2 恢复退出码 0', rReopen.code === 0, `${rReopen.stdout}\n${rReopen.stderr}`);
    assertTreeEqual('场景7 强杀后恢复的 #2 与交错半版源树逐字节一致（含已搬运新卷条目）', BIG_STRIDE, reopenedTarget);

    // 续跑 GC：读日志完成剩余 5 个作业，累计释放达到额外 1 MiB
    const gcResume = runJson(['gc', '--root', lib]);
    const rc = gcResume?.compaction;
    check('场景7 续跑 GC 完成剩余 5 作业：resumed=true、before=3、thisRun=5、status=completed',
      rc?.status === 'completed' && rc?.resumed === true && rc?.jobsDoneBefore === 3 && rc?.jobsCompletedThisRun === 5 &&
      gcResume.compactedPacks === 5,
      JSON.stringify({ st: rc?.status, resumed: rc?.resumed, before: rc?.jobsDoneBefore, run: rc?.jobsCompletedThisRun, cp: gcResume?.compactedPacks }));
    check('场景7 跨强杀累计回收额外 1 MiB（1048576 B），物理释放 ≥1 MiB',
      rc?.cumulativeReclaimedBytes === 1024 * 1024 && rc?.cumulativePhysicalFreedBytes >= 1024 * 1024,
      JSON.stringify({ cum: rc?.cumulativeReclaimedBytes, phys: rc?.cumulativePhysicalFreedBytes }));
    check('场景7 续跑完成后压缩日志已清理', !existsSync(journalFile));
    const stAfter = runJson(['stats', '--root', lib]).accounting;
    check('场景7 最终内容区 = 8 个全新半满卷 / 逻辑载荷 1MiB / 垃圾 0 / 物理字节较开局减少 ≥1MiB',
      listPackFiles(lib).length === 8 &&
      stAfter.packFileCount === 8 && stAfter.packPayloadBytes === 1024 * 1024 && stAfter.garbageBytes === 0 &&
      stAfter.liveBlobBytes === 1024 * 1024 && stAfter.contentTotal < c0 && c0 - stAfter.contentTotal >= 1024 * 1024,
      JSON.stringify({ pf: stAfter.packFileCount, pp: stAfter.packPayloadBytes, g: stAfter.garbageBytes, live: stAfter.liveBlobBytes, c0, after: stAfter.contentTotal }));
    const check7 = runCli(['check', '--root', lib, '--json']);
    const check7Json = JSON.parse(check7.stdout);
    check('场景7 续跑后 check 全部通过（8 卷 / 256 条目）',
      check7.code === 0 && check7Json.ok === true && check7Json.packFilesChecked === 8 && check7Json.packEntriesChecked === 256 &&
      check7Json.corrupt.length === 0, check7.stdout.slice(0, 300));
    const rFinal = runCli(['restore', '--root', lib, 'latest', finalTarget]);
    check('场景7 最终保留素材 latest 恢复码 0', rFinal.code === 0, rFinal.stderr);
    assertTreeEqual('场景7 最终保留的 256 份交错素材完整恢复且字节一致', BIG_STRIDE, finalTarget);

    // ---- 峰值门控的行为级微场景：余量连一个新卷都放不下时，GC 必须挂起且一字节不动 ----
    const sp = join(WORK, 's7-peak');
    const lp = join(sp, 'lib');
    const P1 = join(sp, 'p1');
    const P2 = join(sp, 'p2');
    makeTree(P1, [
      ['m/a0.bin', 4096, 81], ['m/a1.bin', 4096, 82],
      ['m/a2.bin', 4096, 83], ['m/a3.bin', 4096, 84],
    ]);
    copyTreeSubset(P1, P2, ['m/a0.bin', 'm/a2.bin']);
    runCli(['init', '--root', lp, '--history-capacity', '16384', '--ingest-peak', '1MiB',
      '--storage', 'pack', '--pack-target', '8192']);
    const mp1 = runJson(['save', '--root', lp, P1, '-m', '微场景 v1']);
    check('峰值微场景：4×4KiB 按 8KiB 卷目标写成 2 卷', mp1?.seq === 1 && mp1.packsCreated === 2, JSON.stringify(mp1));
    runJson(['config', '--root', lp, '--history-capacity', '8192']);
    const mp2 = runJson(['save', '--root', lp, P2, '-m', '微场景半版']);
    check('峰值微场景：半版 #2 复用 2 份并淘汰 #1', mp2?.seq === 2 && mp2.reusedBlobs === 2 && mp2.evicted?.[0]?.seq === 1);
    const cMicro = runJson(['stats', '--root', lp]).accounting.contentTotal;
    runJson(['config', '--root', lp, '--ingest-peak', String(cMicro + 2048)]); // 余量 2KiB < 新卷 4224B
    const blocked = runJson(['gc', '--root', lp]);
    check('峰值微场景：投影超峰时 GC 挂起（blocked-peak，0 作业完成）',
      blocked?.compaction?.status === 'blocked-peak' && blocked.compaction.jobsCompletedThisRun === 0 &&
      blocked.compaction.blockedJobId,
      JSON.stringify(blocked?.compaction ? { st: blocked.compaction.status, run: blocked.compaction.jobsCompletedThisRun, blocked: blocked.compaction.blockedJobId } : blocked));
    check('峰值微场景：挂起后 2 个旧卷与 blobs 字节均未变化',
      listPackFiles(lp).length === 2 && totalFileBytes(join(lp, 'blobs')) === cMicro,
      `cMicro=${cMicro} now=${totalFileBytes(join(lp, 'blobs'))}`);
    runJson(['config', '--root', lp, '--ingest-peak', '1MiB']);
    const unblocked = runJson(['gc', '--root', lp]);
    check('峰值微场景：放宽峰值后续跑完成 2 个压缩作业、累计回收 8192B',
      unblocked?.compaction?.status === 'completed' && unblocked.compaction.resumed === true &&
      unblocked.compaction.jobsCompletedThisRun === 2 && unblocked.compaction.cumulativeReclaimedBytes === 8192 &&
      unblocked.compactedPacks === 2,
      JSON.stringify(unblocked?.compaction));
    const stMicro = runJson(['stats', '--root', lp]).accounting;
    check('峰值微场景：压缩后 2 卷、逻辑载荷 8192B、垃圾 0',
      stMicro.packFileCount === 2 && stMicro.packPayloadBytes === 8192 && stMicro.garbageBytes === 0);
    const rMicro = runCli(['restore', '--root', lp, '2', join(sp, 'out-v2')]);
    check('峰值微场景：压缩后 #2 恢复码 0', rMicro.code === 0, rMicro.stderr);
    assertTreeEqual('峰值微场景：恢复树与半版源一致', P2, join(sp, 'out-v2'));
  }

  // -------------------------------------------------------------------------
  section('场景 7 附：旧版扁平库（format=1 / blobs/xx/<hash>）直接按原版本编号恢复');
  // -------------------------------------------------------------------------
  {
    const so = join(WORK, 's7-old');
    const lo = join(so, 'old-library');
    const oldV1 = join(FIXTURES, 'studio-v1');
    const oldV2 = join(FIXTURES, 'studio-v2');
    // 不传 --storage：新代码对旧库默认 flat 布局，磁盘上就是升级前的传统结构
    const initOld = runCli(['init', '--root', lo, '--history-capacity', '64MiB', '--ingest-peak', '128MiB']);
    check('旧库兼容：以默认 flat 布局初始化/打开成功', initOld.code === 0, initOld.stderr);
    const o1 = runJson(['save', '--root', lo, oldV1, '-m', '旧库 v1 开场']);
    const o2 = runJson(['save', '--root', lo, oldV2, '-m', '旧库 v2 修订']);
    check('旧库兼容：旧结构连续保存 #1/#2 成功', o1?.seq === 1 && o2?.seq === 2 && o2.reusedBlobs === 2, JSON.stringify({ o1, o2 }));

    const oldMeta = readJsonFile(join(lo, 'library.json'));
    check('旧库兼容：library.json 仍为 format=1 且 storage=flat（旧物理格式）',
      oldMeta.format === 1 && oldMeta.config.storage === 'flat', JSON.stringify({ format: oldMeta.format, storage: oldMeta.config.storage }));
    const expectedOldHashes = unionDedupBytes([oldV1, oldV2]).hashes.size;
    check('旧库兼容：正式载荷仍是 blobs/ab/<sha256> 单文件（9 份去重载荷，无 packs 目录）',
      countFiles(join(lo, 'blobs')) === expectedOldHashes && !existsSync(join(lo, 'blobs', 'packs')),
      `flatFiles=${countFiles(join(lo, 'blobs'))} expected=${expectedOldHashes}`);

    const rOld1 = runCli(['restore', '--root', lo, '1', join(so, 'out-v1')]);
    check('旧库兼容：按原版本编号 1 恢复退出码 0', rOld1.code === 0, `${rOld1.stdout}\n${rOld1.stderr}`);
    assertTreeEqual('旧库兼容：#1 恢复路径与字节等于 fixtures/studio-v1', oldV1, join(so, 'out-v1'));

    const rOldV2 = runCli(['restore', '--root', lo, 'v2', join(so, 'out-v2')]);
    check('旧库兼容：按 v2 选择器恢复退出码 0', rOldV2.code === 0, rOldV2.stderr);
    assertTreeEqual('旧库兼容：v2 恢复路径与字节等于 fixtures/studio-v2', oldV2, join(so, 'out-v2'));

    const oldList = runJson(['list', '--root', lo]);
    const idPrefix: string = oldList.versions[1].id.slice(0, 8);
    const rOldId = runCli(['restore', '--root', lo, idPrefix, join(so, 'out-id')]);
    check('旧库兼容：按版本 ID 前缀恢复 #2 退出码 0', rOldId.code === 0, rOldId.stderr);
    assertTreeEqual('旧库兼容：ID 前缀恢复内容等于 studio-v2', oldV2, join(so, 'out-id'));

    const checkOld = runCli(['check', '--root', lo, '--json']);
    check('旧库兼容：新代码 check 旧扁平库全部通过（码 0）',
      checkOld.code === 0 && JSON.parse(checkOld.stdout).ok === true, checkOld.stdout.slice(0, 200));
  }

  // =========================================================================
  // 总结
  // =========================================================================
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`\n${'═'.repeat(72)}`);
  console.log(`验证结果：通过 ${passed} 项，失败 ${failed} 项，耗时 ${elapsed}s（要求 < 80s）`);
  if (failures.length) {
    console.log('\n失败断言:');
    for (const f of failures) console.log(`  - ${f}`);
    console.log(`${'═'.repeat(72)}\nVERIFY FAILED\n`);
    return 1;
  }
  console.log('全部断言通过 ✅  快照库的保存/列表/恢复/淘汰/峰值/GC/多进程/损坏/崩溃契约均成立。');
  console.log(`可检查的工作目录: ${WORK}`);
  console.log(`${'═'.repeat(72)}\nVERIFY PASSED\n`);
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('验证脚本自身异常:', failDetail(err));
    process.exit(2);
  });
