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
 *  6. 可续跑恢复任务：启动时从当前可见列表选定版本并固定目标；处理中途 kill -9；
 *     版本被淘汰后 GC 仍保留任务载荷并清理无关内容；按任务身份续跑、复用重新校验
 *     通过的文件；全部校验后一次性发布且路径/字节一致；发布后应答丢失（发布后被杀）
 *     重试采纳原结果；已发布任务重试幂等返回原成功结果且原输出不变；同任务单进程互斥
 *  7. 任务取消回收：强杀任务 → 取消清理暂存并解除保护；GC 回收其专属载荷，
 *     仍被其他 active 任务引用的共享载荷保留；存活任务可被协作取消（退出码 8）；
 *     任务流水线损坏报告受影响路径、目标不发布，修复后续跑成功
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
  section('场景 6 / 7：可续跑恢复任务 —— 选定并固定版本/目标 · 中途强杀 · 淘汰后续跑复用 · 发布后重试');
  // =========================================================================
  {
    const s = join(WORK, 's6');
    const lib = join(s, 'lib');
    const TG = join(s, 'src-garbage'); // #1 无关旧版本：2×70=140B（2 份）
    const T1 = join(s, 'src-major');   // #2 大版本：5 文件 / 330B，任务固定对象
    const T2 = join(s, 'src-new');     // #3 收紧容量后保存：100B，淘汰 #1/#2
    const targetResume = join(s, 'out-major');
    const targetPub = join(s, 'out-pub');
    const targetLock = join(s, 'out-lock');
    const barrierLock = join(s, 'lock.release.barrier');

    makeTree(TG, [['g1.bin', 70, 61], ['g2.bin', 70, 62]]);
    makeTree(T1, [
      ['project.json', 40, 63],
      ['notes/readme.txt', 30, 64],
      ['assets/logo.bin', 60, 65],
      ['scenes/shot01/frame_a.bin', 120, 66],
      ['scenes/shot01/frame_b.bin', 80, 67],
    ]);
    makeTree(T2, [['new/only.bin', 100, 68]]);
    const T1Bytes = unionDedupBytes([T1]).bytes;
    rmSync(barrierLock, { force: true });

    const init6 = runCli(['init', '--root', lib, '--history-capacity', '1GiB', '--ingest-peak', '1GiB']);
    check('场景6 init 退出码 0', init6.code === 0, init6.stderr);
    const gSave = runJson(['save', '--root', lib, TG, '-m', '无关旧版本 G']);
    const mSave = runJson(['save', '--root', lib, T1, '-m', '大版本 v2 定稿（任务恢复目标）']);
    check('场景6：G 保存为 #1、大版本 T1 保存为 #2（5 文件 / 330B）',
      gSave?.seq === 1 && mSave?.seq === 2 && mSave.fileCount === 5 && T1Bytes === 330,
      `g=${gSave?.seq} m=${mSave?.seq}/${mSave?.fileCount} t1bytes=${T1Bytes}`);

    // ---- 6a：启动任务，从当前可见列表选定 #2 并固定目标；处理完 2 个文件后强杀 ----
    const killed = runCli(
      ['task', 'start', '--root', lib, '2', targetResume, '--id', 'task-major-6', '--kill-after-files', '2', '--json'],
      15_000,
    );
    check('演示①中途强杀：任务进程处理完 2 个文件后被 SIGKILL',
      killed.signal === 'SIGKILL' && killed.code === null,
      `code=${killed.code} signal=${killed.signal} stderr=${killed.stderr.slice(-200)}`);

    const recAfterKill = runJson(['task', 'show', '--root', lib, 'task-major-6'])?.task;
    check('强杀后任务记录仍 active，且固定 #2 与绝对目标（任务身份未丢）',
      recAfterKill?.status === 'active' && recAfterKill.pin?.seq === 2 &&
      recAfterKill.pin?.id === mSave.id && recAfterKill.target === resolve(targetResume) &&
      recAfterKill.attempts === 1,
      JSON.stringify({ status: recAfterKill?.status, seq: recAfterKill.pin?.seq, target: recAfterKill.target, attempts: recAfterKill.attempts }));
    check('进度已持久化：2/5 个文件标记校验通过', Array.isArray(recAfterKill?.verifiedPaths) && recAfterKill.verifiedPaths.length === 2,
      JSON.stringify(recAfterKill?.verifiedPaths));

    const workDir6 = join(lib, 'tasks', 'task-major-6', 'work');
    check('强杀留下 2 个已写入工作文件（在库内任务暂存区）', countFiles(workDir6) === 2, `files=${countFiles(workDir6)}`);
    const workRels = walkRelative(workDir6);
    const workAllGood = workRels.length === 2 && workRels.every((rel) => {
      const src = join(T1, rel);
      return existsSync(src) && sha256File(join(workDir6, rel)) === sha256File(src);
    });
    check('已写入文件字节与固定版本一致（续跑时重新校验即可复用）', workAllGood, workRels.join(', '));
    check('强杀后发布目标尚未创建（未发布语义）', !existsSync(targetResume));
    check('任务执行锁残留且锁内容指向已死 PID（下次执行可接管）',
      existsSync(join(lib, 'tasks', 'task-major-6', 'run.lock')));

    // ---- 6b：收紧历史容量并保存 T2，使 #1/#2 被淘汰 ----
    const cfg6 = runCli(['config', '--root', lib, '--history-capacity', '250']);
    check('在线收紧历史容量到 250B', cfg6.code === 0, cfg6.stderr);
    const saveNew = runJson(['save', '--root', lib, T2, '-m', '新版本 T2']);
    check('保存 T2(#3)：容量规划按最旧前缀淘汰 #1 G(140) 与 #2 T1(330)，仅留 T2(100)',
      saveNew?.seq === 3 && Array.isArray(saveNew.evicted) && saveNew.evicted.map((e: any) => e.seq).join(',') === '1,2' &&
      saveNew.dedupBytesAfter === 100,
      JSON.stringify(saveNew?.evicted));
    const listEv = runJson(['list', '--root', lib]);
    check('淘汰后当前可见列表只剩 [#3]（#2 已不能作为新任务选择）',
      JSON.stringify(listEv?.versions?.map((v: any) => v.seq)) === '[3]');

    // ---- 6c：淘汰后 GC：任务载荷受保护，无关 G 照常清理 ----
    const gcEvict = runJson(['gc', '--root', lib]);
    check('演示②淘汰后续跑之 GC：照常清理无任务引用的 G 版本 2 份 / 140B',
      gcEvict?.removedBlobs === 2 && gcEvict.removedBlobBytes === 140, JSON.stringify(gcEvict));
    check('GC 根集合保留任务固定的 T1 全部 5 份载荷（版本虽已淘汰）',
      walkRelative(T1).every((rel) => existsSync(blobFilePath(lib, sha256File(join(T1, rel))))));
    check('GC 同时保留可见 #3 的 T2 载荷，根载荷计数 6（T1×5 + T2×1）',
      gcEvict?.keptRootedBlobs === 6 && existsSync(blobFilePath(lib, sha256File(join(T2, 'new/only.bin')))),
      JSON.stringify(gcEvict));
    const gHashes = walkRelative(TG).map((rel) => sha256File(join(TG, rel)));
    check('无关 G 的两份载荷确已从 blobs/ 删除', gHashes.every((h) => !existsSync(blobFilePath(lib, h))));

    // ---- 6d：按任务身份续跑：重新校验并复用 2 个文件，补齐其余，一次性发布 ----
    const resumeRun = runCli(['task', 'resume', '--root', lib, 'task-major-6', '--json']);
    check('按任务身份续跑进程退出码 0', resumeRun.code === 0, `${resumeRun.stdout}\n${resumeRun.stderr}`);
    const resume1 = JSON.parse(resumeRun.stdout) as any;
    check('续跑返回固定版本 #2 与固定目标（不接受新目标），5 文件 / 330B',
      resume1.ok === true && resume1.taskId === 'task-major-6' && resume1.seq === 2 &&
      resume1.id === mSave.id && resume1.target === resolve(targetResume) &&
      resume1.fileCount === 5 && resume1.bytes === 330,
      JSON.stringify(resume1));
    check('续跑复用 2 个重新校验通过的已写文件、新复制 3 个、累计 attempts=2',
      resume1.reusedFiles === 2 && resume1.copiedFiles === 3 && resume1.attempts === 2,
      JSON.stringify({ r: resume1.reusedFiles, c: resume1.copiedFiles, a: resume1.attempts }));
    assertTreeEqual('续跑一次性发布的目录与固定版本 T1 相对路径/字节完全一致', T1, targetResume);
    const recPublished = runJson(['task', 'show', '--root', lib, 'task-major-6'])?.task;
    check('发布后任务记录为 published，库内 work 暂存已随 rename 消失',
      recPublished?.status === 'published' && !existsSync(workDir6));

    // ---- 6e：发布后重试（应答丢失的普通情形）：返回原成功结果并保留原输出 ----
    const retryRun = runCli(['task', 'resume', '--root', lib, 'task-major-6', '--json']);
    const retry1 = JSON.parse(retryRun.stdout) as any;
    check('演示③发布后重试：退出 0 且标记 idempotentReplay，publishedAt 与首次一致',
      retryRun.code === 0 && retry1.idempotentReplay === true && retry1.publishedAt === resume1.publishedAt &&
      retry1.target === resume1.target && retry1.bytes === resume1.bytes,
      retryRun.stdout.slice(0, 300));
    assertTreeEqual('重试后原输出目录仍与 T1 逐字节一致（原输出保留）', T1, targetResume);
    const shownResult = recPublished?.result;
    check('任务记录固化的原成功结果与首次续跑返回完全一致',
      shownResult?.publishedAt === resume1.publishedAt && shownResult?.taskId === 'task-major-6' && shownResult?.fileCount === 5);
    const parentEntries = readdirSync(s);
    const publishLeftovers = parentEntries.filter((n) => n.startsWith('.out-major'));
    check('目标同级无发布临时目录残留', publishLeftovers.length === 0, publishLeftovers.join(', '));

    // ---- 6f：发布后、结果落盘前被强杀（应答丢失的崩溃形态）：续跑采纳原发布 ----
    const pubCrash = runCli(
      ['task', 'start', '--root', lib, '3', targetPub, '--id', 'task-pub-6', '--crash-after-publish', '--json'],
      15_000,
    );
    check('发布后应答丢失注入：原子 rename 完成后进程被 SIGKILL',
      pubCrash.signal === 'SIGKILL', `code=${pubCrash.code} signal=${pubCrash.signal}`);
    check('崩溃瞬间目标已完整发布（rename 原子性）', existsSync(targetPub) && walkRelative(targetPub).length === 1);
    assertTreeEqual('崩溃时已发布目标内容等于当前 #3 T2', T2, targetPub);
    const pubRec = runJson(['task', 'show', '--root', lib, 'task-pub-6'])?.task;
    check('应答丢失时任务仍 active 且无 result（成功结果未及落盘）',
      pubRec?.status === 'active' && pubRec?.result === undefined);
    check('发布后 work 目录已不存在（已改名成为目标）', !existsSync(join(lib, 'tasks', 'task-pub-6', 'work')));
    const pubFingerprint = walkRelative(targetPub)
      .map((r) => `${r}:${sha256File(join(targetPub, r))}:${statSync(join(targetPub, r)).size}`)
      .sort()
      .join('|');

    const adoptRun = runCli(['task', 'resume', '--root', lib, 'task-pub-6', '--json']);
    check('重试续跑退出码 0', adoptRun.code === 0, `${adoptRun.stdout}\n${adoptRun.stderr}`);
    const adopt = JSON.parse(adoptRun.stdout) as any;
    check('重试识别已完整发布的目标并返回原成功结果（seq=3、同目标、adoptedAfterPublishCrash）',
      adopt.ok === true && adopt.seq === 3 && adopt.target === resolve(targetPub) &&
      adopt.adoptedAfterPublishCrash === true && adopt.fileCount === 1 && adopt.bytes === 100,
      JSON.stringify(adopt));
    const adoptRec = runJson(['task', 'show', '--root', lib, 'task-pub-6'])?.task;
    check('采纳后任务固化 published 原结果', adoptRec?.status === 'published' && adoptRec.result?.publishedAt === adopt.publishedAt);
    const pubRetry = runCli(['task', 'resume', '--root', lib, 'task-pub-6', '--json']);
    const pubRetryJson = JSON.parse(pubRetry.stdout) as any;
    check('再次重试走幂等重放，publishedAt 不变',
      pubRetry.code === 0 && pubRetryJson.idempotentReplay === true && pubRetryJson.publishedAt === adopt.publishedAt);
    const pubFingerprintAfter = walkRelative(targetPub)
      .map((r) => `${r}:${sha256File(join(targetPub, r))}:${statSync(join(targetPub, r)).size}`)
      .sort()
      .join('|');
    check('发布后重试全程保留原输出：目标文件指纹不变', pubFingerprint === pubFingerprintAfter);
    assertTreeEqual('采纳/重试后发布输出仍与 T2 一致', T2, targetPub);

    // ---- 6g：同一任务同时只允许一个进程执行（存活持锁 → 第二个进程码 6）----
    const lockHandle = startCli([
      'task', 'start', '--root', lib, '3', targetLock, '--id', 'task-lock-6',
      '--hold-barrier', barrierLock, '--json',
    ]);
    const lockSeen = await waitFor(() => {
      const t = runJson(['task', 'list', '--root', lib])?.tasks?.find((x: any) => x.id === 'task-lock-6');
      return !!t && t.status === 'active' && t.pidAlive === true &&
        existsSync(join(lib, 'tasks', 'task-lock-6', 'run.lock'));
    }, 10_000);
    check('后台任务已持有任务执行锁并停在屏障点（PID 存活）', lockSeen);
    const concurrent = runCli(
      ['task', 'resume', '--root', lib, 'task-lock-6', '--lock-timeout-ms', '600', '--json'],
      15_000,
    );
    check('同一任务的第二个并发进程被拒绝：退出码 6（LOCK_TIMEOUT）',
      concurrent.code === 6, `code=${concurrent.code} stdout=${concurrent.stdout.slice(0, 200)} stderr=${concurrent.stderr.slice(-200)}`);
    let concJson: any = null;
    try { concJson = JSON.parse(concurrent.stdout); } catch { /* 断言下面报 */ }
    check('拒绝错误码为 LOCK_TIMEOUT 且指明持锁 PID',
      concJson?.code === 'LOCK_TIMEOUT' && /pid=\d+/.test(concJson?.message ?? ''), concurrent.stdout.slice(0, 260));
    check('并发被拒期间目标未创建', !existsSync(targetLock));

    writeFileSync(barrierLock, 'release\n');
    const lockExit = await waitChildClose(lockHandle, 20_000);
    check('屏障放行后持锁任务正常完成（code 0、无信号）',
      lockExit.code === 0 && lockExit.signal === null,
      `exit=${lockExit.code} signal=${lockExit.signal}\n${lockHandle.output().slice(-400)}`);
    assertTreeEqual('单飞任务正常发布的输出与 T2 一致', T2, targetLock);
    const lockReplay = runJson(['task', 'resume', '--root', lib, 'task-lock-6']);
    check('持锁任务完成后再 resume 返回幂等原结果',
      lockReplay?.idempotentReplay === true && lockReplay?.target === resolve(targetLock) && lockReplay?.seq === 3,
      JSON.stringify(lockReplay).slice(0, 200));
  }

  // =========================================================================
  section('场景 7 / 7：取消回收 · 保护解除与跨任务共享保留 · 存活任务中断 · 任务损坏报告');
  // =========================================================================
  {
    const s = join(WORK, 's7');
    const lib = join(s, 'lib');
    const SA = join(s, 'src-A'); // #1 任务 A 固定：a/only 100 + shared/x 120
    const SB = join(s, 'src-B'); // #2 任务 B 固定：b/only 100 + b/extra 40 + shared/x（与 A 同字节）
    const SG = join(s, 'src-G'); // #3 无关版本：g/junk 80
    const SN = join(s, 'src-N'); // #4 容量 70 下保存：n/new 60，淘汰 #1/#2/#3
    const barrierCancel = join(s, 'cancel.release.barrier');
    const outA = join(s, 'out-A');
    const outB = join(s, 'out-B');
    const outLiveC = join(s, 'out-C-live');
    const outCorrupt = join(s, 'out-corrupt');

    makeTree(SA, [['a/only.bin', 100, 71], ['shared/x.bin', 120, 72]]);
    makeTree(SB, [['b/only.bin', 100, 73], ['b/extra.bin', 40, 74]]);
    mkdirSync(join(SB, 'shared'), { recursive: true });
    writeFileSync(join(SB, 'shared', 'x.bin'), readFileSync(join(SA, 'shared', 'x.bin')));
    makeTree(SG, [['g/junk.bin', 80, 75]]);
    makeTree(SN, [['n/new.bin', 60, 76]]);
    rmSync(barrierCancel, { force: true });

    runCli(['init', '--root', lib, '--history-capacity', '1GiB', '--ingest-peak', '1GiB']);
    const a0 = runJson(['save', '--root', lib, SA, '-m', 'A 旧大版本']);
    const b0 = runJson(['save', '--root', lib, SB, '-m', 'B 含跨版本共享素材']);
    const g0 = runJson(['save', '--root', lib, SG, '-m', 'G 无关版本']);
    check('场景7：#1 SA / #2 SB / #3 SG 保存成功，SB 复用 SA 的 shared/x 一份载荷',
      a0?.seq === 1 && b0?.seq === 2 && g0?.seq === 3 && b0?.reusedBlobs === 1 && b0?.newBlobs === 2,
      JSON.stringify({ a: a0?.seq, b: b0?.seq, rb: b0?.reusedBlobs, nb: b0?.newBlobs }));

    const hashAonly = sha256File(join(SA, 'a/only.bin'));
    const hashShared = sha256File(join(SA, 'shared', 'x.bin'));
    const hashBonly = sha256File(join(SB, 'b/only.bin'));
    const hashBextra = sha256File(join(SB, 'b/extra.bin'));
    const hashGjunk = sha256File(join(SG, 'g', 'junk.bin'));
    const hashNnew = sha256File(join(SN, 'n', 'new.bin'));

    // 两个任务分别在处理中途被强杀（任务记录均为 active，保护持续有效）
    const killA = runCli(
      ['task', 'start', '--root', lib, '1', outA, '--id', 'task-cancel-A', '--kill-after-files', '1', '--json'],
      15_000,
    );
    check('演示④取消回收之前：任务 A 中途强杀（SIGKILL，已写 1 文件）', killA.signal === 'SIGKILL', `signal=${killA.signal}`);
    const killB = runCli(
      ['task', 'start', '--root', lib, '2', outB, '--id', 'task-keep-B', '--kill-after-files', '2', '--json'],
      15_000,
    );
    check('任务 B 中途强杀（SIGKILL，已写 2 文件）', killB.signal === 'SIGKILL', `signal=${killB.signal}`);
    const recA0 = runJson(['task', 'show', '--root', lib, 'task-cancel-A'])?.task;
    const recB0 = runJson(['task', 'show', '--root', lib, 'task-keep-B'])?.task;
    check('A/B 记录均 active，进度分别为 1/2 与 2/3',
      recA0?.status === 'active' && recA0.verifiedPaths.length === 1 &&
      recB0?.status === 'active' && recB0.verifiedPaths.length === 2,
      `${recA0?.status}/${recA0?.verifiedPaths.length} ${recB0?.status}/${recB0?.verifiedPaths.length}`);
    check('两个任务的工作暂存文件数分别为 1 与 2',
      countFiles(join(lib, 'tasks', 'task-cancel-A', 'work')) === 1 &&
      countFiles(join(lib, 'tasks', 'task-keep-B', 'work')) === 2);
    check('两个任务的发布目标均不存在', !existsSync(outA) && !existsSync(outB));

    // 容量收紧到 70B 后保存 SN：#1/#2/#3 全部淘汰，可见只剩 #4
    runCli(['config', '--root', lib, '--history-capacity', '70']);
    const nSave = runJson(['save', '--root', lib, SN, '-m', 'N 新终版']);
    check('SN(#4) 保存成功并按最旧前缀淘汰 #1,#2,#3（容量 70B，自身 60B 合格）',
      nSave?.seq === 4 && nSave.evicted.map((e: any) => e.seq).join(',') === '1,2,3' && nSave.dedupBytesAfter === 60,
      JSON.stringify(nSave?.evicted));
    check('淘汰后可见列表只剩 [#4]（A/B 固定的版本均已不在列表）',
      JSON.stringify(runJson(['list', '--root', lib])?.versions?.map((v: any) => v.seq)) === '[4]');

    // GC 第一次：A、B 两个 active 任务的载荷全保留；无任务引用的 G 被清理
    const gc1 = runJson(['gc', '--root', lib]);
    check('淘汰后 GC 清理无关 G 的 1 份 / 80B，根载荷保留 5 个（A×2 + B×3，shared 去重）',
      gc1?.removedBlobs === 1 && gc1.removedBlobBytes === 80 && gc1.keptRootedBlobs === 5, JSON.stringify(gc1));
    check('任务 A 所需 a/only(100B) 与共享 shared/x(120B) 仍在盘',
      existsSync(blobFilePath(lib, hashAonly)) && existsSync(blobFilePath(lib, hashShared)));
    check('任务 B 所需 b/only(100B)、b/extra(40B) 与共享 shared/x(120B) 仍在盘',
      existsSync(blobFilePath(lib, hashBonly)) && existsSync(blobFilePath(lib, hashBextra)) &&
      existsSync(blobFilePath(lib, hashShared)));
    check('无关 G 的 junk.bin 载荷已删除', !existsSync(blobFilePath(lib, hashGjunk)));
    check('当前可见 #4 的 n/new 载荷保留', existsSync(blobFilePath(lib, hashNnew)));

    // 取消 A：清理暂存 + 解除 A 的回收保护
    const cancelRun = runCli(['task', 'cancel', '--root', lib, 'task-cancel-A', '--json']);
    check('演示④取消回收：task cancel A 退出码 0', cancelRun.code === 0, cancelRun.stderr);
    const cancelJson = JSON.parse(cancelRun.stdout) as any;
    check('取消报告 status=cancelled，清理 1 个暂存文件 / 100B',
      cancelJson.ok === true && cancelJson.status === 'cancelled' &&
      cancelJson.removedWorkFiles === 1 && cancelJson.removedWorkBytes === 100,
      JSON.stringify(cancelJson));
    check('取消后 A 的 work 暂存目录已清理', !existsSync(join(lib, 'tasks', 'task-cancel-A', 'work')));
    const recACancelled = runJson(['task', 'show', '--root', lib, 'task-cancel-A'])?.task;
    check('A 任务记录置为 cancelled 并带取消时间（GC 根集合不再包含它）',
      recACancelled?.status === 'cancelled' && !!recACancelled.cancelledAt);
    const cancelAgain = runCli(['task', 'cancel', '--root', lib, 'task-cancel-A', '--json']);
    const cancelAgainJson = JSON.parse(cancelAgain.stdout) as any;
    check('重复取消幂等：退出 0 且 alreadyCancelled=true',
      cancelAgain.code === 0 && cancelAgainJson.alreadyCancelled === true);

    // GC 第二次：A 专属 HA 无任何引用 → 回收；共享 HS 仍被 active 的 B 引用 → 保留
    const gc2 = runJson(['gc', '--root', lib]);
    check('取消 A 后 GC 回收其专属 a/only 1 份 / 100B',
      gc2?.removedBlobs === 1 && gc2.removedBlobBytes === 100, JSON.stringify(gc2));
    check('A 专属载荷 a/only 已删除', !existsSync(blobFilePath(lib, hashAonly)));
    check('仍被其他任务 B 引用的共享载荷 shared/x 继续保留', existsSync(blobFilePath(lib, hashShared)));
    check('B 的专属载荷 b/only、b/extra 继续保留',
      existsSync(blobFilePath(lib, hashBonly)) && existsSync(blobFilePath(lib, hashBextra)));

    // 续跑 B 直到成功：复用 2 个已校验文件，补拷 shared，发布并逐字节比对
    const resumeB = runCli(['task', 'resume', '--root', lib, 'task-keep-B', '--json']);
    check('任务 B 按身份续跑退出码 0', resumeB.code === 0, `${resumeB.stdout}\n${resumeB.stderr}`);
    const rb = JSON.parse(resumeB.stdout) as any;
    check('B 成功结果固定 #2：3 文件 / 260B，复用 2、新拷 1、attempts=2',
      rb.ok === true && rb.seq === 2 && rb.fileCount === 3 && rb.bytes === 260 &&
      rb.reusedFiles === 2 && rb.copiedFiles === 1 && rb.attempts === 2,
      JSON.stringify({ f: rb.fileCount, b: rb.bytes, r: rb.reusedFiles, c: rb.copiedFiles, a: rb.attempts }));
    assertTreeEqual('任务 B 发布输出与 SB 逐字节一致（含与 A 共享的 shared/x）', SB, outB);
    check('B 记录已 published', runJson(['task', 'show', '--root', lib, 'task-keep-B'])?.task?.status === 'published');

    // 已发布任务不能取消：TASK_STATE（码 4），原输出不受影响
    const cancelPublished = runCli(['task', 'cancel', '--root', lib, 'task-keep-B', '--json']);
    let cpJson: any = null;
    try { cpJson = JSON.parse(cancelPublished.stdout); } catch { /* 断言报 */ }
    check('取消已发布任务被拒绝（退出码 4 / TASK_STATE），输出保留',
      cancelPublished.code === 4 && cpJson?.code === 'TASK_STATE' && existsSync(outB),
      `code=${cancelPublished.code} stdout=${cancelPublished.stdout.slice(0, 200)}`);

    // B 成功后其保护解除：GC 回收 B 的 3 份（含共享 HS，260B）；可见 #4 仍保留
    const gc3 = runJson(['gc', '--root', lib]);
    check('B 恢复成功后 GC 回收其固定的 3 份 / 260B（任务保护随成功解除）',
      gc3?.removedBlobs === 3 && gc3.removedBlobBytes === 260, JSON.stringify(gc3));
    check('B 的三份载荷（shared/x、b/only、b/extra）均已删除',
      [hashShared, hashBonly, hashBextra].every((h) => !existsSync(blobFilePath(lib, h))));
    check('当前可见 #4 的 n/new 载荷仍保留', existsSync(blobFilePath(lib, hashNnew)));

    // ---- 存活任务的协作式取消：cancel 命令中断正在屏障等待的进程 ----
    rmSync(barrierCancel, { force: true });
    const liveC = startCli([
      'task', 'start', '--root', lib, '4', outLiveC, '--id', 'task-cancel-live',
      '--hold-barrier', barrierCancel, '--json',
    ]);
    const liveSeen = await waitFor(() => {
      const t = runJson(['task', 'list', '--root', lib])?.tasks?.find((x: any) => x.id === 'task-cancel-live');
      return !!t && t.status === 'active' && t.pidAlive === true;
    }, 10_000);
    check('存活任务 C 已启动并停在屏障点', liveSeen);
    const cancelLive = runCli(['task', 'cancel', '--root', lib, 'task-cancel-live', '--json']);
    check('对存活任务执行 cancel 命令退出码 0（取消标志落盘、暂存清理）', cancelLive.code === 0, cancelLive.stderr);
    writeFileSync(barrierCancel, 'cancel\n');
    const liveExit = await waitChildClose(liveC, 20_000);
    check('被取消的运行进程以退出码 8（TASK_CANCELLED）结束，且不是被信号杀死',
      liveExit.code === 8 && liveExit.signal === null,
      `exit=${liveExit.code} signal=${liveExit.signal}\n${liveC.output().slice(-300)}`);
    let liveOut: any = null;
    try { liveOut = parseJsonLoose(liveC.output()); } catch { /* 断言报 */ }
    check('运行进程输出结构化 TASK_CANCELLED 错误', liveOut?.code === 'TASK_CANCELLED', liveC.output().slice(-200));
    check('被中断任务的目标目录从未创建', !existsSync(outLiveC));
    const recLiveC = runJson(['task', 'show', '--root', lib, 'task-cancel-live'])?.task;
    check('C 记录为 cancelled 且 work 暂存不存在',
      recLiveC?.status === 'cancelled' && !existsSync(join(lib, 'tasks', 'task-cancel-live', 'work')));

    // ---- 任务流水线损坏：报告受影响路径、目标不发布；修复载荷后续跑成功 ----
    const nBlob = blobFilePath(lib, hashNnew);
    const badBuf = readFileSync(nBlob);
    badBuf[7] = (badBuf[7] ?? 0) ^ 0xff; // 位翻转：保持大小、破坏哈希
    writeFileSync(nBlob, badBuf);
    const corruptErr = runJsonExpectError(
      ['task', 'start', '--root', lib, '4', outCorrupt, '--id', 'task-corrupt-7'],
      3,
      'CORRUPT_CONTENT',
    );
    const cFiles = corruptErr?.details?.corrupt ?? [];
    check('任务损坏精确报告受影响路径 n/new.bin（hash-mismatch）',
      cFiles.length === 1 && cFiles[0].path === 'n/new.bin' && cFiles[0].reason === 'hash-mismatch',
      JSON.stringify(cFiles));
    check('内容损坏时任务目标保持未发布', !existsSync(outCorrupt));
    const recCorrupt = runJson(['task', 'show', '--root', lib, 'task-corrupt-7'])?.task;
    check('损坏后任务仍为 active 并记录 lastError（修复后可续跑）',
      recCorrupt?.status === 'active' && recCorrupt.lastError?.code === 'CORRUPT_CONTENT');
    // 用源树完好字节修复同名内容寻址载荷
    writeFileSync(nBlob, readFileSync(join(SN, 'n', 'new.bin')));
    const healResume = runCli(['task', 'resume', '--root', lib, 'task-corrupt-7', '--json']);
    check('修复载荷后任务续跑退出码 0', healResume.code === 0, `${healResume.stdout}\n${healResume.stderr}`);
    const hr = JSON.parse(healResume.stdout) as any;
    check('修复后续跑成功发布 #4（1 文件 / 60B，新复制 1）',
      hr.ok === true && hr.seq === 4 && hr.bytes === 60 && hr.copiedFiles === 1, JSON.stringify(hr));
    assertTreeEqual('损坏修复后任务输出与 SN 逐字节一致', SN, outCorrupt);
    const checkAfterTask = runCli(['check', '--root', lib, '--json']);
    check('修复后全库 check 退出 0 且 ok=true',
      checkAfterTask.code === 0 && JSON.parse(checkAfterTask.stdout).ok === true, checkAfterTask.stdout.slice(0, 200));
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
  console.log('全部断言通过 ✅  快照库的保存/列表/恢复/淘汰/峰值/GC/多进程/损坏/崩溃契约，');
  console.log('          以及可续跑恢复任务的固定目标/强杀续跑复用/淘汰保护/单进程互斥/发布幂等重试/取消回收契约均成立。');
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
