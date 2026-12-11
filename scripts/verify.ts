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
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

/** 模拟“拔掉/接回备份盘”：把备份盘目录改名，CLI 即判定其离线/在线。 */
function renameBackup(from: string, to: string): void {
  renameSync(from, to);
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
  section('场景 1 / 8：自带夹具 · 保存 · 列表 · 跨路径/跨版本去重 · 字节级恢复');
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
  section('场景 2 / 8：历史容量最小淘汰 + 入库峰值 + GC 回收未回收载荷');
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
  section('场景 3 / 8：多进程并发 —— 暂停的恢复固定已淘汰版本，保存/GC 并行');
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
  section('场景 4 / 8：损坏内容 —— 受影响文件报告 · 目标不发布 · 自愈 · 其他版本可恢复');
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
  section('场景 5 / 8：强制终止（kill -9）后重开只见完整提交，残留可回收、锁可接管');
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
  section('场景 6 / 8：离线灾备 —— 班前基线 · 盘离线照常保存/GC · 接回只追加 · 2MiB 约束');
  // =========================================================================
  {
    const s = join(WORK, 's6');
    const lib = join(s, 'lib');
    const backup = join(s, 'backup-disk');
    const backupOffline = join(s, 'backup-disk-OFFLINE');
    const src = join(s, 'studio');
    const MiB = 1024 * 1024;
    const KiB = 1024;

    // ---- 6.1 班前：32 MiB 共用底图 + 工程文件，建库、保存、基线 ----
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'basemap.img'), sizedBytes(61, 32 * MiB));
    writeFileSync(join(src, 'project.json'), Buffer.from('{"shift":"night"}'));
    runCli(['init', '--root', lib, '--history-capacity', '256MiB', '--ingest-peak', '512MiB']);
    const baseSave = runJson(['save', '--root', lib, src, '-m', '班前基线版本']);
    check('班前保存为 #1', baseSave?.seq === 1 && baseSave.fileCount === 2, JSON.stringify(baseSave).slice(0, 200));

    const bInit = runJson(['backup', 'init', backup, '--root', lib]);
    check('backup init 建立基线（1 基线帧、复制全部载荷约 32MiB）',
      bInit?.ok === true && bInit.journalFrames === 1 && bInit.blobsCopied === 2 &&
        bInit.blobBytesCopied === 32 * MiB + Buffer.byteLength('{"shift":"night"}'),
      JSON.stringify(bInit).slice(0, 240));
    check('基线后待发箱清空（基线版本已被基线帧覆盖）',
      runJson(['backup', 'status', '--root', lib])?.outboxPending === 0);

    // ---- 6.2 拔盘：离线期间连续四次各替换一份 256 KiB 音轨 ----
    renameBackup(backup, backupOffline);
    const offline = runJson(['backup', 'status', '--root', lib]);
    check('备份盘离线被识别（online=false），保存不受影响', offline.configured === true && offline.online === false);
    const syncOffline = runJson(['backup', 'sync', '--root', lib]);
    check('盘离线时 backup sync 安全空转且报告积压数',
      syncOffline.online === false && syncOffline.framesShipped === 0 && syncOffline.pendingOutbox === 0);

    const trackSeeds = [71, 72, 73, 74];
    for (let i = 0; i < 4; i++) {
      const dir = join(src, 'audio');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'track.wav'), sizedBytes(trackSeeds[i], 256 * KiB));
      writeFileSync(join(src, 'project.json'), Buffer.from(`{"shift":"night","take":${i + 1}}`));
      const r = runJson(['save', '--root', lib, src, '-m', `第${i + 1}次替换音轨`]);
      check(`第${i + 1}次离线保存成功为 #${i + 2}（底图复用、仅音轨等为新增量）`,
        r?.seq === i + 2 && r.reusedBlobs >= 1, JSON.stringify(r).slice(0, 160));
    }
    const pendingAfter4 = runJson(['backup', 'status', '--root', lib]);
    check('离线四次保存后待发箱积压 4 条', pendingAfter4.outboxPending === 4,
      `pending=${pendingAfter4.outboxPending}`);

    // ---- 6.3 离线期间 GC：未送走的载荷必须被 outbox 根保留 ----
    const gcOffline = runJson(['gc', '--root', lib]);
    check('盘离线 GC 不回收任何未送走载荷（removedBlobs=0）',
      gcOffline.removedBlobs === 0 && gcOffline.removedBlobBytes === 0, JSON.stringify(gcOffline));

    // ---- 6.4 接回：只在盘尾追加，计量基线之外的全部送达数据 ----
    const bytesBefore = totalFileBytes(backupOffline);
    renameBackup(backupOffline, backup);
    const sync1 = runJson(['backup', 'sync', '--root', lib]);
    const bytesAfter = totalFileBytes(backup);
    const totalShipped = bytesAfter - bytesBefore;
    check('接回后一次 sync 送出 4 个完整保存帧，待发箱清零',
      sync1.framesShipped === 4 && sync1.pendingOutbox === 0 && sync1.lastCompleteSeq === 5,
      JSON.stringify(sync1));
    check('每份 256KiB 音轨只送一次：新增 4 份音轨 + 4 份工程文件小载荷',
      sync1.blobsCopied === 8, `blobsCopied=${sync1.blobsCopied}`);
    check('★ 基线之外送到备份盘的全部数据 ≤ 2 MiB（实际约 1 MiB）',
      totalShipped <= 2 * MiB, `实际送达 ${totalShipped} B = ${(totalShipped / MiB).toFixed(3)} MiB`);
    check('其中新增载荷字节 = 4×256KiB + 小工程文件（<1.1MiB）',
      sync1.blobBytesShipped === 4 * 256 * KiB +
        trackSeeds.reduce((sum, _, i) => sum + Buffer.byteLength(`{"shift":"night","take":${i + 1}}`), 0),
      `blobBytesShipped=${sync1.blobBytesShipped}`);

    // 只追加校验：盘上仍是一个 journal.log，且完整帧 = 基线 1 + 保存 4
    const status1 = runJson(['backup', 'status', '--root', lib]);
    check('备份盘日志帧 = 5（1 基线 + 4 保存），无半次保存',
      status1.backupFrames === 5 && status1.tornFrames === 0 && status1.lastCompleteSeq === 5,
      JSON.stringify({ f: status1.backupFrames, t: status1.tornFrames }));

    // ---- 6.5 sync 幂等：再 sync 不产生任何写入 ----
    const sync2 = runJson(['backup', 'sync', '--root', lib]);
    check('重复 sync 幂等（0 帧、0 载荷、0 追加）',
      sync2.framesShipped === 0 && sync2.blobsCopied === 0 && sync2.blobBytesShipped === 0 &&
        sync2.journalBytesAppended === 0, JSON.stringify(sync2));

    // ---- 6.6 原库丢失：默认恢复到最后一次完整保存，逐字节还原并继续编号 ----
    const recovered = join(s, 'recovered');
    const rec = runJson(['backup', 'recover', backup, recovered]);
    check('默认恢复到最后完整保存点 seq=5', rec?.point?.kind === 'save' && rec.point.seq === 5,
      JSON.stringify(rec?.point));
    check('恢复库可见版本 1..5，nextSeq 接续为 6', rec.versions === 5 && rec.nextSeq === 6);
    const recProbe = join(s, 'rec-probe');
    runCli(['restore', '--root', recovered, 'latest', recProbe]);
    assertTreeEqual('恢复库还原最后一次保存的全部素材（含 32MiB 底图与第4份音轨）', src, recProbe);

    // 恢复后继续编号入库
    writeFileSync(join(src, 'audio', 'track.wav'), sizedBytes(75, 256 * KiB));
    const afterRec = runJson(['save', '--root', recovered, src, '-m', '恢复后继续入库']);
    check('恢复出的库继续编号入库为 #6', afterRec?.seq === 6, JSON.stringify(afterRec).slice(0, 160));

    // ---- 6.7 时间点恢复：任一次完整保存都能重建当时的版本列表与素材 ----
    for (const take of [2, 3, 4]) {
      const seq = take + 1; // 第 take 次替换对应版本序号
      const target = join(s, `rec-at${seq}`);
      const r = runJson(['backup', 'recover', backup, target, '--at-seq', String(seq)]);
      check(`--at-seq ${seq} 恢复到第 ${take} 次完整保存点`, r?.point?.seq === seq && r.nextSeq === seq + 1,
        JSON.stringify(r?.point));
      if (seq < 5) {
        // 早于最后完整保存点的时间点恢复必须脱钩，避免同序号新帧污染只追加盘
        check(`时间点恢复 #${seq} 与原备份盘脱钩（backupDetached=true）`,
          r.backupDetached === true, JSON.stringify({ detached: r.backupDetached }));
        check('脱钩库的 backup status 显示未配置备份盘',
          runJson(['backup', 'status', '--root', target])?.configured === false);
      }
      // 重建当时的源树做字节比对
      const expectDir = join(s, `expect-take${take}`);
      mkdirSync(expectDir, { recursive: true });
      writeFileSync(join(expectDir, 'basemap.img'), sizedBytes(61, 32 * MiB));
      mkdirSync(join(expectDir, 'audio'), { recursive: true });
      writeFileSync(join(expectDir, 'audio', 'track.wav'), sizedBytes(trackSeeds[take - 1], 256 * KiB));
      writeFileSync(join(expectDir, 'project.json'), Buffer.from(`{"shift":"night","take":${take}}`));
      const probe = join(s, `probe-take${take}`);
      runCli(['restore', '--root', target, 'latest', probe]);
      assertTreeEqual(`保存点 #${seq} 的素材与第 ${take} 次替换时逐字节一致`, expectDir, probe);
    }

    // 默认恢复（最后点）应保持与原盘接续，且原盘只追加日志不被后续保存破坏
    check('默认恢复库 backupDetached=false 且仍登记原备份盘',
      rec.backupDetached === false &&
        (JSON.parse(readFileSync(join(recovered, 'library.json'), 'utf8'))?.backup?.path ?? '') === backup);
    const badPoint = runJsonExpectError(['backup', 'recover', backup, join(s, 'no-such-point'), '--at-seq', '999'], 4, 'VERSION_NOT_FOUND');
    check('不存在的保存点返回 VERSION_NOT_FOUND', badPoint?.code === 'VERSION_NOT_FOUND');

    // ---- 6.8 错误防护：非空目录拒绝建基线；跨库配对拒绝 ----
    const otherLib = join(s, 'other-lib');
    runCli(['init', '--root', otherLib]);
    const mismatch = runJsonExpectError(['backup', 'init', backup, '--root', otherLib], 4, 'BAD_ARGS');
    check('对非空备份盘再次 backup init 被拒绝', mismatch?.code === 'BAD_ARGS');
  }

  // =========================================================================
  section('场景 7 / 8：离线灾备 —— 淘汰版本仍可恢复 · 接收中断半次保存 · 归档取回');
  // =========================================================================
  {
    const s = join(WORK, 's7');
    const lib = join(s, 'lib');
    const backup = join(s, 'disk');
    const offline = join(s, 'disk-off');
    const v1 = join(s, 'v1');
    const v2 = join(s, 'v2');
    const v3 = join(s, 'v3');
    makeTree(v1, [['f.bin', 150, 81]]);
    makeTree(v2, [['f.bin', 150, 82]]);
    makeTree(v3, [['f.bin', 150, 83]]);

    runCli(['init', '--root', lib, '--history-capacity', '200', '--ingest-peak', '1000000']);
    runJson(['save', '--root', lib, v1, '-m', 'v1']);
    runJson(['backup', 'init', backup, '--root', lib]);

    // 离线两次保存：历史容量 200B 导致 #1、#2 依次被淘汰
    renameBackup(backup, offline);
    const sv2 = runJson(['save', '--root', lib, v2, '-m', 'v2']);
    const sv3 = runJson(['save', '--root', lib, v3, '-m', 'v3']);
    check('离线保存 v2/v3 依次淘汰 #1、#2',
      sv2.evicted?.map((e: any) => e.seq).join() === '1' && sv3.evicted?.map((e: any) => e.seq).join() === '2');
    check('主库当前只剩可见 #3（#1/#2 已淘汰，主库无法新恢复）',
      JSON.stringify(runJson(['list', '--root', lib]).versions.map((x: any) => x.seq)) === '[3]');
    // 离线 GC 保留未送走的淘汰载荷
    check('离线 GC 保留待发箱固定的全部载荷（0 回收）',
      runJson(['gc', '--root', lib]).removedBlobs === 0);

    renameBackup(offline, backup);
    const sync = runJson(['backup', 'sync', '--root', lib]);
    check('接回后淘汰版本的保存帧与载荷全部送达（2 帧、2 份新载荷各 150B）',
      sync.framesShipped === 2 && sync.blobsCopied === 2 && sync.blobBytesShipped === 300, JSON.stringify(sync));

    // 恢复到 seq=2：该点 #1 刚被淘汰，归档中应保留 #1 的完整素材
    const at2 = join(s, 'rec-at2');
    const r2 = runJson(['backup', 'recover', backup, at2, '--at-seq', '2']);
    check('保存点 #2：可见 1 个版本、归档 1 个已淘汰版本（#1）',
      r2.versions === 1 && r2.archivedVersions === 1 && r2.nextSeq === 3, JSON.stringify(r2));
    runCli(['restore', '--root', at2, '1', join(s, 'arch-v1'), '--archived']);
    assertTreeEqual('已淘汰的 #1 仍能按原路径原字节从备份恢复', v1, join(s, 'arch-v1'));

    // 默认恢复到最后点 seq=3：归档同时含 #1、#2
    const latest = join(s, 'rec-latest');
    const rl = runJson(['backup', 'recover', backup, latest]);
    check('最后保存点：可见 #3，归档 #1/#2 共 2 个', rl.versions === 1 && rl.archivedVersions === 2);
    runCli(['restore', '--root', latest, '2', join(s, 'arch-v2'), '--archived']);
    assertTreeEqual('归档 #2 素材逐字节正确', v2, join(s, 'arch-v2'));
    runCli(['restore', '--root', latest, '3', join(s, 'vis-v3')]);
    assertTreeEqual('可见 #3 素材逐字节正确', v3, join(s, 'vis-v3'));
    check('恢复库 GC 保留归档载荷（0 回收），归档可反复取回',
      runJson(['gc', '--root', latest]).removedBlobs === 0);

    // ---- 7.x 接收进程中断：盘尾只留半次保存，默认回到上一次完整保存 ----
    const lib2 = join(s, 'lib2');
    const disk2 = join(s, 'disk2');
    const w1 = join(s, 'w1');
    const w2 = join(s, 'w2');
    makeTree(w1, [['a.bin', 100, 91]]);
    makeTree(w2, [['b.bin', 100, 92]]);
    runCli(['init', '--root', lib2, '--history-capacity', '1GiB', '--ingest-peak', '1GiB']);
    runJson(['save', '--root', lib2, w1, '-m', 'w1']);
    runJson(['backup', 'init', disk2, '--root', lib2]);
    runJson(['save', '--root', lib2, w2, '-m', 'w2']);
    const torn = runCli(['backup', 'sync', '--root', lib2, '--fault', 'torn-journal'], 15_000);
    check('故障注入的接收进程被 SIGKILL（盘尾留半次保存）', torn.signal === 'SIGKILL',
      `code=${torn.code} signal=${torn.signal}`);
    const stTorn = runJson(['backup', 'status', '--root', lib2]);
    check('status 报告盘尾 1 个半次保存，最后完整点仍是基线（seq=0）',
      stTorn.tornFrames === 1 && stTorn.lastCompleteSeq === 0 && stTorn.outboxPending === 1,
      JSON.stringify({ t: stTorn.tornFrames, seq: stTorn.lastCompleteSeq, p: stTorn.outboxPending }));

    const reSync = runJson(['backup', 'sync', '--root', lib2]);
    check('重新 sync 截断半帧并补送完整帧（tornFramesTruncated=1，完整点 seq=2）',
      reSync.tornFramesTruncated === 1 && reSync.framesShipped === 1 && reSync.lastCompleteSeq === 2,
      JSON.stringify(reSync));
    const rec2 = runJson(['backup', 'recover', disk2, join(s, 'rec2')]);
    check('恢复默认到上一次完整保存 #2，无残留半帧',
      rec2.point.kind === 'save' && rec2.point.seq === 2 && rec2.tornFramesIgnored === 0,
      JSON.stringify(rec2.point));
    assertTreeEqual('恢复库 #2 素材完整', w2, (() => {
      const probe = join(s, 'rec2-probe');
      runCli(['restore', '--root', join(s, 'rec2'), 'latest', probe]);
      return probe;
    })());
    const cont = runJson(['save', '--root', join(s, 'rec2'), w2, '-m', '恢复后继续']);
    check('半次保存恢复出的库仍能继续编号入库（#3）', cont?.seq === 3, JSON.stringify(cont).slice(0, 120));

    // ---- 7.y “帧已落盘但待发记录未删”的崩溃窗口：重连 sync 必须清掉过时记录，
    //         否则它会永久固定载荷、造成 GC 泄漏 ----
    const lib3 = join(s, 'lib3');
    const disk3 = join(s, 'disk3');
    const z1 = join(s, 'z1');
    makeTree(z1, [['k.bin', 80, 95]]);
    runCli(['init', '--root', lib3, '--history-capacity', '1GiB', '--ingest-peak', '1GiB']);
    runJson(['save', '--root', lib3, z1, '-m', 'z1']);
    runJson(['backup', 'init', disk3, '--root', lib3]);
    const z2 = join(s, 'z2');
    makeTree(z2, [['m.bin', 70, 96]]);
    const z2save = runJson(['save', '--root', lib3, z2, '-m', 'z2']);
    const z2seq = z2save.seq as number;
    // 先正常 sync 把帧送走……
    runJson(['backup', 'sync', '--root', lib3]);
    check('正常 sync 后待发箱为空', runJson(['backup', 'status', '--root', lib3]).outboxPending === 0);
    // …再人工伪造一条“帧在盘上、记录却残留”的过时待发记录
    const framePayload = (() => {
      const meta = JSON.parse(readFileSync(join(lib3, 'library.json'), 'utf8'));
      return {
        format: 1, libraryId: meta.libraryId, kind: 'save', seq: z2seq,
        version: meta.versions.find((v: any) => v.seq === z2seq),
        visibleAfter: meta.versions, evicted: [], evictions: [],
        nextSeqAfter: meta.nextSeq, config: meta.config, createdAt: new Date().toISOString(),
      };
    })();
    writeFileSync(join(lib3, 'outbox', `${z2seq}.json`), JSON.stringify(framePayload));
    check('伪造的过时待发记录存在且固定载荷', existsSync(join(lib3, 'outbox', `${z2seq}.json`)));
    const syncOrphan = runJson(['backup', 'sync', '--root', lib3]);
    check('重连 sync 识别并删除“已落盘帧”的过时待发记录（不重复送帧）',
      syncOrphan.framesShipped === 0 && !existsSync(join(lib3, 'outbox', `${z2seq}.json`)),
      JSON.stringify(syncOrphan));
    check('清理后待发箱归零，备份盘完整点不变',
      runJson(['backup', 'status', '--root', lib3]).outboxPending === 0 && syncOrphan.lastCompleteSeq === z2seq);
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
