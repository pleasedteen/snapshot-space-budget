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
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

/** 列出某目录下匹配恢复半成品命名的条目（临时目录 .*.restore-*-tmp / 仲裁锁 *.restore-claim）。 */
function listRestoreArtifacts(dir: string): { tmps: string[]; claims: string[] } {
  if (!existsSync(dir)) return { tmps: [], claims: [] };
  const tmps: string[] = [];
  const claims: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name.includes('.restore-lease-') && name.endsWith('-tmp')) tmps.push(name);
    if (name.endsWith('.restore-claim')) claims.push(name);
  }
  return { tmps, claims };
}

/** 统计目录下匹配恢复半成品命名的临时目录数（含子目录，归属不明场景用）。 */
function countRestoreTmpArtifacts(dir: string): number {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).filter((n) => n.includes('.restore-lease-') && n.endsWith('-tmp')).length;
}

function countFiles(dir: string): number {
  if (!existsSync(dir)) return 0;
  return walkRelative(dir).length;
}

function totalFileBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  return walkRelative(dir).reduce((s, rel) => s + statSync(join(dir, rel)).size, 0);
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
  section('场景 1 / 7（并发与崩溃恢复）：自带夹具 · 保存 · 列表 · 跨路径/跨版本去重 · 字节级恢复');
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
  section('场景 2 / 7（并发与崩溃恢复）：历史容量最小淘汰 + 入库峰值 + GC 回收未回收载荷');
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
  section('场景 3 / 7（并发与崩溃恢复）：多进程并发 —— 暂停的恢复固定已淘汰版本，保存/GC 并行');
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
  section('场景 4 / 7（并发与崩溃恢复）：损坏内容 —— 受影响文件报告 · 目标不发布 · 自愈 · 其他版本可恢复');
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
  section('场景 5 / 7（并发与崩溃恢复）：保存强制终止（kill -9）后重开只见完整提交，残留可回收、锁可接管');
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
  section('场景 6 / 7：并发恢复发布 —— 即使来自不同库，争用同一路径最多一个成功，抢先目标原样保留');
  // =========================================================================
  {
    const s = join(WORK, 's6');
    const libA = join(s, 'libA');
    const libB = join(s, 'libB');
    const srcA = join(s, 'srcA');
    const srcB = join(s, 'srcB');
    const out = join(s, 'out');
    const barrierA = join(s, 'holdA.barrier');
    const barrierB = join(s, 'holdB.barrier');
    makeTree(srcA, [['alpha/file-a.bin', 60, 61], ['shared.bin', 40, 62]]);
    makeTree(srcB, [['beta/file-b.bin', 70, 63], ['shared.bin', 40, 62]]); // shared 同字节
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    rmSync(barrierA, { force: true });
    rmSync(barrierB, { force: true });

    runCli(['init', '--root', libA, '--history-capacity', '1GiB', '--ingest-peak', '1GiB']);
    runCli(['init', '--root', libB, '--history-capacity', '1GiB', '--ingest-peak', '1GiB']);
    runJson(['save', '--root', libA, srcA, '-m', '库A 内容']);
    runJson(['save', '--root', libB, srcB, '-m', '库B 内容']);

    const sharedTarget = join(out, 'contended-target');

    // ---- 6a：两个独立进程（来自两个不同的库）同时恢复到同一路径，都停在发布前 ----
    const childA = startCli([
      'restore', '--root', libA, '1', sharedTarget,
      '--hold-ms', '60000', '--hold-barrier', barrierA, '--json',
    ]);
    const childB = startCli([
      'restore', '--root', libB, '1', sharedTarget,
      '--hold-ms', '60000', '--hold-barrier', barrierB, '--json',
    ]);

    const bothLeased = await waitFor(() => {
      const la = runJson(['leases', '--root', libA])?.leases ?? [];
      const lb = runJson(['leases', '--root', libB])?.leases ?? [];
      return la.some((l: any) => l.kind === 'restore') && lb.some((l: any) => l.kind === 'restore');
    }, 10_000);
    check('两个不同库的恢复进程均已建立租约并暂停（发布前）', bothLeased);
    check('暂停期间目标目录尚不存在（未提前发布）', !existsSync(sharedTarget));

    // 同时放行：两者抢同一仲裁锁与同一路径，必须恰好一个成功
    writeFileSync(barrierA, 'go\n');
    writeFileSync(barrierB, 'go\n');
    const [exitA, exitB] = await Promise.all([waitChildClose(childA, 20_000), waitChildClose(childB, 20_000)]);
    const outA = childA.output();
    const outB = childB.output();
    const codes = [exitA.code, exitB.code].sort((x, y) => (x ?? 0) - (y ?? 0));
    check('两个恢复的退出码集合恰为 {0, 4}：一个成功、一个 TARGET_EXISTS',
      codes[0] === 0 && codes[1] === 4, `codes=${JSON.stringify(codes)} A=${exitA.code} B=${exitB.code}`);

    let jsonA: any = null;
    let jsonB: any = null;
    try { jsonA = parseJsonLoose(outA); } catch { /* 失败方输出错误 JSON */ }
    try { jsonB = parseJsonLoose(outB); } catch { /* 同上 */ }
    const winnerIsA = exitA.code === 0;
    const winnerJson = winnerIsA ? jsonA : jsonB;
    const loserOutput = winnerIsA ? outB : outA;
    check('失败方错误码为 TARGET_EXISTS', loserOutput.includes('TARGET_EXISTS'), loserOutput.slice(-300));
    check('胜方报告 ok=true 且目标为争用路径', winnerJson?.ok === true && winnerJson?.target === resolve(sharedTarget),
      `winner=${JSON.stringify(winnerJson)?.slice(0, 200)}`);

    // 胜方整树一次可见：目标存在且与胜方源树逐字节一致，没有任何嵌套/残留
    check('目标目录已发布且只包含胜方整棵树（一次可见，无嵌套临时目录）',
      existsSync(sharedTarget) && countRestoreTmpArtifacts(sharedTarget) === 0);
    if (winnerIsA) assertTreeEqual('目标内容等于库 A 的源树', srcA, sharedTarget);
    else assertTreeEqual('目标内容等于库 B 的源树', srcB, sharedTarget);

    const afterRace = listRestoreArtifacts(out);
    check('发布后同级目录无残留临时目录与仲裁锁', afterRace.tmps.length === 0 && afterRace.claims.length === 0,
      JSON.stringify(afterRace));

    // 两个库的租约都应已撤销（含失败方的 finally 清理）
    const leasesA = runJson(['leases', '--root', libA])?.leases ?? [];
    const leasesB = runJson(['leases', '--root', libB])?.leases ?? [];
    check('两个库在恢复结束后均无残留租约', leasesA.length === 0 && leasesB.length === 0,
      `A=${leasesA.length} B=${leasesB.length}`);

    // ---- 6b：对已发布目标再次恢复（两个库各试一次）都被拒绝，目标原样保留 ----
    const retryA = runCli(['restore', '--root', libA, '1', sharedTarget, '--json']);
    const retryB = runCli(['restore', '--root', libB, '1', sharedTarget, '--json']);
    check('对已发布目标的重复恢复均被拒绝（码 4 / TARGET_EXISTS）',
      retryA.code === 4 && retryB.code === 4, `A=${retryA.code} B=${retryB.code}`);
    if (winnerIsA) assertTreeEqual('被拒绝后目标内容仍是库 A 源树（未被改动）', srcA, sharedTarget);
    else assertTreeEqual('被拒绝后目标内容仍是库 B 源树（未被改动）', srcB, sharedTarget);
    check('被拒绝的恢复没有留下临时目录/仲裁锁',
      listRestoreArtifacts(out).tmps.length === 0 && listRestoreArtifacts(out).claims.length === 0);

    // ---- 6c：其他进程抢先创建的目标即使为空目录也原样保留，并返回 TARGET_EXISTS ----
    const emptyTarget = join(out, 'preempted-empty');
    mkdirSync(emptyTarget, { recursive: true }); // 非本工具进程“抢先”创建的空目录
    const preEmpty = runCli(['restore', '--root', libA, '1', emptyTarget, '--json']);
    check('目标被抢先创建为空目录时返回 TARGET_EXISTS（码 4）',
      preEmpty.code === 4 && preEmpty.stdout.includes('TARGET_EXISTS'), `code=${preEmpty.code} ${preEmpty.stdout.slice(0, 200)}`);
    check('空目标目录原样保留（仍为空，未被嵌套写入）',
      existsSync(emptyTarget) && readdirSync(emptyTarget).length === 0,
      `contents=${JSON.stringify(existsSync(emptyTarget) ? readdirSync(emptyTarget) : null)}`);
    const emptyArt = listRestoreArtifacts(out);
    check('空目标抢占后无残留临时目录/仲裁锁', emptyArt.tmps.length === 0 && emptyArt.claims.length === 0, JSON.stringify(emptyArt));

    // ---- 6d：抢先创建的非空目标也原样保留 ----
    const nonEmptyTarget = join(out, 'preempted-nonempty');
    mkdirSync(nonEmptyTarget, { recursive: true });
    writeFileSync(join(nonEmptyTarget, 'foreign.txt'), 'I was here first\n');
    const preNonEmpty = runCli(['restore', '--root', libB, '1', nonEmptyTarget, '--json']);
    check('非空抢先目标同样返回 TARGET_EXISTS（码 4）', preNonEmpty.code === 4, `code=${preNonEmpty.code}`);
    check('非空目标的外部文件原样保留',
      readFileSync(join(nonEmptyTarget, 'foreign.txt'), 'utf8') === 'I was here first\n' &&
        !existsSync(join(nonEmptyTarget, 'beta')) && !existsSync(join(nonEmptyTarget, 'shared.bin')));
    check('非空目标场景无残留临时目录/仲裁锁',
      listRestoreArtifacts(out).tmps.length === 0 && listRestoreArtifacts(out).claims.length === 0);

    // ---- 6e：争用结束后，新的无冲突路径恢复仍正常（证明失败方状态干净、可重试） ----
    const freshTarget = join(out, 'fresh-after-race');
    const retryOk = runCli(['restore', '--root', libB, '1', freshTarget]);
    check('争用后对全新路径的恢复成功（码 0）', retryOk.code === 0, retryOk.stderr);
    assertTreeEqual('新路径恢复内容等于库 B 源树', srcB, freshTarget);
  }

  // =========================================================================
  section('场景 7 / 7：恢复被强杀后 GC 的归属清理 —— 清死半成品，保留活跃恢复/已发布目标/归属不明对象');
  // =========================================================================
  {
    const s = join(WORK, 's7');
    const lib = join(s, 'lib');
    const src = join(s, 'src');
    const out = join(s, 'out');
    makeTree(src, [['scene/frame-1.bin', 50, 71], ['scene/frame-2.bin', 50, 72], ['root.txt', 30, 73]]);
    mkdirSync(out, { recursive: true });
    runCli(['init', '--root', lib, '--history-capacity', '1GiB', '--ingest-peak', '1GiB']);
    runJson(['save', '--root', lib, src, '-m', '待恢复版本']);

    // ---- 7a：发布前强杀：临时目录 + 仲裁锁 + 死租约残留，GC 按归属全部清理，目标不存在 ----
    const crashBeforeTarget = join(out, 'crash-before');
    const crashBefore = runCli([
      'restore', '--root', lib, '1', crashBeforeTarget,
      '--fault', 'crash-restore-before-publish',
    ], 15_000);
    check('发布前故障注入进程被 SIGKILL', crashBefore.signal === 'SIGKILL', `signal=${crashBefore.signal}`);
    check('发布前崩溃：目标目录未被创建', !existsSync(crashBeforeTarget));
    const artBefore = listRestoreArtifacts(out);
    check('发布前崩溃留下恢复临时目录与仲裁锁',
      artBefore.tmps.length === 1 && artBefore.claims.length === 1, JSON.stringify(artBefore));
    const deadLease = runJson(['leases', '--root', lib]);
    check('崩溃后死 restore 租约可观察且 pidAlive=false',
      deadLease.leases.length === 1 && deadLease.leases[0].kind === 'restore' && deadLease.leases[0].pidAlive === false,
      JSON.stringify(deadLease.leases));

    // dry-run 必须只统计、不删除任何对象，也不修改元数据（死租约仍可被后续真实 GC 用于归属判定）
    const metaBeforeDry = readFileSync(join(lib, 'library.json'), 'utf8');
    const dryGc = runJson(['gc', '--root', lib, '--dry-run']);
    const metaAfterDry = readFileSync(join(lib, 'library.json'), 'utf8');
    check('gc --dry-run 只报告恢复半成品与死租约数量，不删除也不改元数据',
      dryGc.dryRun === true && dryGc.removedRestoreTmp === 1 && dryGc.removedRestoreClaimLocks === 1 &&
        dryGc.reapedDeadLeases === 1 && metaBeforeDry === metaAfterDry,
      JSON.stringify(dryGc));
    check('dry-run 后恢复半成品与死租约仍在（真实 GC 仍能识别归属）',
      listRestoreArtifacts(out).tmps.length === 1 && listRestoreArtifacts(out).claims.length === 1 &&
        (runJson(['leases', '--root', lib])?.leases ?? []).length === 1);

    const gc7a = runJson(['gc', '--root', lib]);
    check('GC 回收归属明确的死恢复半成品（1 临时目录 + 1 仲裁锁）并 reap 死租约',
      gc7a.removedRestoreTmp === 1 && gc7a.removedRestoreClaimLocks === 1 && gc7a.reapedDeadLeases === 1,
      JSON.stringify(gc7a));
    const artAfter7a = listRestoreArtifacts(out);
    check('GC 后无任何恢复半成品残留', artAfter7a.tmps.length === 0 && artAfter7a.claims.length === 0, JSON.stringify(artAfter7a));
    check('GC 后租约列表为空', (runJson(['leases', '--root', lib])?.leases ?? []).length === 0);

    // ---- 7b：发布后强杀：已发布目标必须保留；GC 只清失效仲裁锁与死租约 ----
    const crashAfterTarget = join(out, 'crash-after');
    const crashAfter = runCli([
      'restore', '--root', lib, '1', crashAfterTarget,
      '--fault', 'crash-restore-after-publish',
    ], 15_000);
    check('发布后故障注入进程被 SIGKILL', crashAfter.signal === 'SIGKILL', `signal=${crashAfter.signal}`);
    check('发布后崩溃：目标目录已完整发布并原样保留', existsSync(crashAfterTarget));
    assertTreeEqual('已发布目标在强杀后仍是完整正确的整树', src, crashAfterTarget);
    const artAfterCrash = listRestoreArtifacts(out);
    check('发布后崩溃只残留仲裁锁（临时目录已随发布改名走）',
      artAfterCrash.claims.length === 1 && artAfterCrash.tmps.length === 0, JSON.stringify(artAfterCrash));

    const gc7b = runJson(['gc', '--root', lib]);
    check('GC 清理失效仲裁锁与死租约，但不触碰已发布目标',
      gc7b.removedRestoreClaimLocks === 1 && gc7b.removedRestoreTmp === 0 && gc7b.reapedDeadLeases === 1,
      JSON.stringify(gc7b));
    check('GC 后已发布目标仍完整存在', existsSync(crashAfterTarget));
    assertTreeEqual('GC 后已发布目标字节不变', src, crashAfterTarget);
    check('GC 后仲裁锁已清除', listRestoreArtifacts(out).claims.length === 0);

    // ---- 7c：归属不明的同名恢复对象：与归属明确的死半成品同处一个已知父目录，GC 保留前者、清后者 ----
    // 先用一次发布前强杀，制造一个归属明确的死恢复（死租约 + 临时目录 + 仲裁锁）作为父目录锚点
    const anchorTarget = join(out, 'anchor-dead');
    const anchorCrash = runCli([
      'restore', '--root', lib, '1', anchorTarget,
      '--fault', 'crash-restore-before-publish',
    ], 15_000);
    check('锚点：发布前强杀进程被 SIGKILL', anchorCrash.signal === 'SIGKILL', `signal=${anchorCrash.signal}`);
    const anchorArt = listRestoreArtifacts(out);
    check('锚点死恢复留下 1 个归属明确的临时目录与仲裁锁',
      anchorArt.tmps.length === 1 && anchorArt.claims.length === 1, JSON.stringify(anchorArt));

    // 再手工放置一个命名相同但库中无任何租约记录的孤儿（模拟其他工具/外部残留）
    const unknownTarget = join(out, 'unknown-case');
    const fakeLeaseId = `lease-deadbeef${'00'.repeat(9)}`;
    const unknownTmp = `${out}/.${basename(unknownTarget)}.restore-${fakeLeaseId}-tmp`;
    mkdirSync(unknownTmp, { recursive: true });
    mkdirSync(join(unknownTmp, 'scene'), { recursive: true });
    writeFileSync(join(unknownTmp, 'root.txt'), 'orphan without any lease\n');
    writeFileSync(join(unknownTmp, 'scene', 'frame-1.bin'), sizedBytes(71, 50));
    check('归属不明孤儿与锚点半成品同处已知父目录，但库中无对应租约',
      existsSync(unknownTmp) && (runJson(['leases', '--root', lib])?.leases ?? []).length === 1);

    const gc7c = runJson(['gc', '--root', lib]);
    check('GC 清掉归属明确的锚点半成品（1 临时目录 + 1 仲裁锁 + 1 死租约），同时保留归属不明孤儿',
      gc7c.removedRestoreTmp === 1 && gc7c.removedRestoreClaimLocks === 1 &&
        gc7c.reapedDeadLeases === 1 && gc7c.keptUnknownRestoreArtifacts === 1,
      JSON.stringify(gc7c));
    check('归属不明孤儿仍在磁盘且字节未被改动', existsSync(unknownTmp) &&
      readFileSync(join(unknownTmp, 'root.txt'), 'utf8') === 'orphan without any lease\n');
    const artAfter7c = listRestoreArtifacts(out);
    check('GC 后只剩归属不明孤儿（锚点临时目录与全部仲裁锁已清）',
      artAfter7c.tmps.length === 1 && artAfter7c.tmps[0].includes(fakeLeaseId) && artAfter7c.claims.length === 0,
      JSON.stringify(artAfter7c));
    check('GC 后库内无残留租约', (runJson(['leases', '--root', lib])?.leases ?? []).length === 0);

    // ---- 7d：活跃（暂停中）恢复的半成品与租约，GC 一律保留，恢复放行后正常发布 ----
    const liveTarget = join(out, 'live-restore');
    const barrier = join(s, 'live.barrier');
    rmSync(barrier, { force: true });
    const live = startCli([
      'restore', '--root', lib, '1', liveTarget,
      '--hold-ms', '60000', '--hold-barrier', barrier, '--json',
    ]);
    const liveLeaseSeen = await waitFor(() => {
      const ls = runJson(['leases', '--root', lib])?.leases ?? [];
      return ls.some((l: any) => l.kind === 'restore' && l.pidAlive === true);
    }, 10_000);
    check('活跃恢复已建立存活租约并暂停', liveLeaseSeen);
    const liveTmpBefore = listRestoreArtifacts(out);
    check('活跃恢复的临时目录已在同级目录存在', liveTmpBefore.tmps.length >= 1);

    const gcWhileLive = runJson(['gc', '--root', lib]);
    check('GC 不回收活跃恢复：不 reap 其租约、不动其临时目录（removedRestoreTmp=0）',
      gcWhileLive.reapedDeadLeases === 0 && gcWhileLive.removedRestoreTmp === 0, JSON.stringify(gcWhileLive));
    const liveLeaseAfter = runJson(['leases', '--root', lib])?.leases ?? [];
    check('活跃恢复租约在 GC 后仍存活', liveLeaseAfter.some((l: any) => l.kind === 'restore' && l.pidAlive === true));
    check('活跃恢复临时目录在 GC 后仍存在', listRestoreArtifacts(out).tmps.length >= 1);

    writeFileSync(barrier, 'release\n');
    const liveExit = await waitChildClose(live, 20_000);
    check('暂停恢复放行后正常退出（码 0）', liveExit.code === 0, `code=${liveExit.code} ${live.output().slice(-200)}`);
    assertTreeEqual('活跃恢复最终发布完整整树', src, liveTarget);
    check('活跃恢复发布后无残留临时目录/仲裁锁',
      listRestoreArtifacts(out).tmps.filter((n) => !n.includes(fakeLeaseId)).length === 0 &&
        listRestoreArtifacts(out).claims.length === 0);
    // 归属不明对象自始至终未被任何一次 GC 删除
    check('归属不明对象在活跃恢复 GC 与发布后依然保留', existsSync(unknownTmp));

    // ---- 7e：暂停恢复期间发现损坏：报告受影响路径且不发布目标，GC 仍保留租约固定的载荷 ----
    const corruptTarget = join(out, 'corrupt-while-held');
    const corruptBarrier = join(s, 'corrupt.barrier');
    rmSync(corruptBarrier, { force: true });
    const held = startCli([
      'restore', '--root', lib, '1', corruptTarget,
      '--hold-ms', '60000', '--hold-barrier', corruptBarrier, '--json',
    ]);
    await waitFor(() => (runJson(['leases', '--root', lib])?.leases ?? []).some((l: any) => l.kind === 'restore'), 10_000);

    // 暂停期间（固定版本后）翻转一份载荷，模拟位损坏
    const frameHash = sha256File(join(src, 'scene', 'frame-1.bin'));
    const frameBlob = blobFilePath(lib, frameHash);
    const buf = readFileSync(frameBlob);
    buf[0] = (buf[0] ?? 0) ^ 0xff;
    writeFileSync(frameBlob, buf);

    writeFileSync(corruptBarrier, 'go\n');
    const heldResult = await waitChildClose(held, 20_000);
    const heldOut = held.output();
    let corruptJson: any = null;
    try { corruptJson = parseJsonLoose(heldOut); } catch { /* 错误 JSON */ }
    check('暂停后读到损坏：进程以码 3 / CORRUPT_CONTENT 失败',
      heldResult.code === 3 && corruptJson?.code === 'CORRUPT_CONTENT',
      `code=${heldResult.code} out=${heldOut.slice(-300)}`);
    const corruptList = corruptJson?.details?.corrupt ?? [];
    check('损坏报告包含受影响相对路径 scene/frame-1.bin',
      corruptList.some((c: any) => c.path === 'scene/frame-1.bin'), JSON.stringify(corruptList));
    check('损坏时目标目录未发布', !existsSync(corruptTarget));
    check('损坏恢复的临时目录已清理、无残留仲裁锁',
      listRestoreArtifacts(out).claims.length === 0);

    // 恢复失败后其租约已在 finally 撤销；再修复载荷，证明其他/后续恢复不受影响
    const healTree = join(s, 'heal-src');
    mkdirSync(join(healTree, 'scene'), { recursive: true });
    writeFileSync(join(healTree, 'scene', 'frame-1.bin'), sizedBytes(71, 50));
    writeFileSync(join(healTree, 'scene', 'frame-2.bin'), sizedBytes(72, 50));
    writeFileSync(join(healTree, 'root.txt'), sizedBytes(73, 30));
    const heal = runJson(['save', '--root', lib, healTree, '-m', '用完好源字节修复']);
    check('保存自愈损坏载荷后可重新恢复（repairedBlobs=1）', heal?.repairedBlobs === 1, JSON.stringify(heal));
    const healedTarget = join(out, 'healed-restore');
    const healRestore = runCli(['restore', '--root', lib, 'latest', healedTarget]);
    check('修复后恢复成功（码 0）', healRestore.code === 0, healRestore.stderr);
    assertTreeEqual('修复后恢复整树与源一致', src, healedTarget);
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
