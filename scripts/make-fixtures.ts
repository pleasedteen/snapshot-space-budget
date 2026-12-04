/**
 * 生成自带数据夹具 fixtures/：一个动画工作室的三组定稿素材版本 + 一组跨路径重复内容。
 * 内容全部由确定性算法/固定字符串生成，重复文件保证字节完全一致，
 * 供 README 演示、scripts/demo.sh 与 scripts/verify.ts 使用。
 *
 * 运行: npm run fixtures   （或 npx tsx scripts/make-fixtures.ts）
 */
import { mkdirSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const fixturesRoot = join(here, '..', 'fixtures');

/** 确定性伪随机字节：同一 seed+size 永远得到同一缓冲，不同 seed 内容不同。 */
function deterministicBytes(seed: number, size: number): Buffer {
  const out = Buffer.alloc(size);
  let state = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i++) {
    // xorshift32
    state ^= (state << 13) >>> 0;
    state ^= state >>> 17;
    state ^= (state << 5) >>> 0;
    state >>>= 0;
    out[i] = state & 0xff;
  }
  return out;
}

/** 带可读头的“帧数据”，头部含 seed/帧号，便于人眼辨认。 */
function frameData(seed: number, frame: string, size: number, tag: string): Buffer {
  const header = Buffer.from(
    `ANIM-STUDIO FRAME payload\nframe=${frame}\ntag=${tag}\nseed=${seed}\nsize=${size}\n----\n`,
    'utf8',
  );
  const body = deterministicBytes(seed, Math.max(0, size - header.length));
  return Buffer.concat([header, body]);
}

interface SpecFile {
  path: string;
  content: Buffer | string;
}

const projectJson = (version: string, title: string, shots: string[]) =>
  JSON.stringify(
    {
      studio: '雾港动画工作室',
      project: '《雾港信使》',
      version,
      title,
      fps: 24,
      resolution: '1920x1080',
      shots,
      generatedBy: 'make-fixtures',
    },
    null,
    2,
  ) + '\n';

const scriptV1 = `《雾港信使》第一幕 分镜脚本（v1 定稿候选）
镜头 01：清晨雾港，信使划船进入画面。
镜头 02：灯塔亮起，信使抬头。
备注：本版用于快照库演示。
`;

const scriptV2 = `《雾港信使》第一幕 分镜脚本（v2 修订）
镜头 01：清晨雾港，信使划船进入画面（frame_001 重绘：加强雾气）。
镜头 02：灯塔亮起，信使抬头（frame_002 沿用上一版）。
镜头 03：码头交接信件（新增）。
备注：frame_002 与 logo 与 v1 字节相同，用于跨版本去重演示。
`;

const scriptV3 = `《雾港信使》终幕 分镜脚本（v3 终版）
镜头 03：码头交接信件。
镜头 04：信使登塔，灯光扫过海面（新增结尾镜头）。
备注：全新结尾素材，与 v1/v2 内容不相交。
`;

// 跨版本共享的固定字节
const logoBytes = frameData(101, 'logo', 260, 'studio-logo');
const frame002V1 = frameData(202, 'shot01/frame_002', 480, 'lighthouse-wide');

const versions: Record<string, { label: string; files: SpecFile[] }> = {
  'studio-v1': {
    label: 'v1 开场镜头',
    files: [
      { path: 'project.json', content: projectJson('v1', '开场镜头', ['shot01']) },
      { path: 'notes/script.txt', content: scriptV1 },
      { path: 'scenes/shot01/frame_001.dat', content: frameData(201, 'shot01/frame_001', 512, 'boat-fog') },
      { path: 'scenes/shot01/frame_002.dat', content: frame002V1 },
      { path: 'assets/logo.dat', content: logoBytes },
    ],
  },
  'studio-v2': {
    label: 'v2 修订加镜头',
    files: [
      { path: 'project.json', content: projectJson('v2', '修订加镜头', ['shot01', 'shot02']) },
      { path: 'notes/script.txt', content: scriptV2 },
      { path: 'scenes/shot01/frame_001.dat', content: frameData(2011, 'shot01/frame_001', 640, 'boat-fog-repaint') },
      { path: 'scenes/shot01/frame_002.dat', content: frame002V1 }, // 与 v1 完全相同
      { path: 'scenes/shot02/frame_001.dat', content: frameData(203, 'shot02/frame_001', 700, 'dock-letter') },
      { path: 'assets/logo.dat', content: logoBytes }, // 与 v1 完全相同
    ],
  },
  'studio-v3': {
    label: 'v3 结尾终版',
    files: [
      { path: 'project.json', content: projectJson('v3', '结尾终版', ['shot02', 'shot03']) },
      { path: 'notes/script.txt', content: scriptV3 },
      { path: 'scenes/shot03/frame_001.dat', content: frameData(301, 'shot03/frame_001', 820, 'tower-climb') },
      { path: 'scenes/shot03/frame_002.dat', content: frameData(302, 'shot03/frame_002', 900, 'light-sweep') },
      { path: 'assets/ending.dat', content: frameData(303, 'ending', 360, 'ending-card') },
    ],
  },
};

const duplicateDemo: SpecFile[] = [
  { path: 'team-a/identical-frame.dat', content: frameData(777, 'dup-frame', 333, 'same-content-different-path') },
  { path: 'team-b/identical-frame.dat', content: frameData(777, 'dup-frame', 333, 'same-content-different-path') },
  {
    path: 'README.txt',
    content: '本目录中 team-a 与 team-b 下的 identical-frame.dat 字节完全相同，\n' +
      '保存为一个版本后，快照库只在 blobs/ 中保留一份载荷（跨路径去重）。\n',
  },
];

function writeTree(dir: string, files: SpecFile[]): Array<{ path: string; hash: string; size: number }> {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const entries: Array<{ path: string; hash: string; size: number }> = [];
  for (const f of files) {
    const buf = typeof f.content === 'string' ? Buffer.from(f.content, 'utf8') : f.content;
    const full = join(dir, f.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, buf);
    entries.push({
      path: f.path,
      hash: createHash('sha256').update(buf).digest('hex'),
      size: buf.length,
    });
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

function main(): void {
  rmSync(fixturesRoot, { recursive: true, force: true });
  mkdirSync(fixturesRoot, { recursive: true });

  const manifest: Record<string, unknown> = {
    description: '动画工作室快照库自带数据夹具（确定性生成，可重复运行 npm run fixtures 重建）',
    generatedAt: new Date().toISOString(),
    versions: {} as Record<string, { label: string; dir: string; files: Array<{ path: string; hash: string; size: number }> }>,
    duplicateDemo: { dir: 'duplicate-demo', files: [] as Array<{ path: string; hash: string; size: number }> },
  };

  for (const [name, spec] of Object.entries(versions)) {
    const entries = writeTree(join(fixturesRoot, name), spec.files);
    (manifest.versions as Record<string, unknown>)[name] = { label: spec.label, dir: name, files: entries };
  }
  (manifest.duplicateDemo as { files: unknown[] }).files = writeTree(join(fixturesRoot, 'duplicate-demo'), duplicateDemo);

  writeFileSync(join(fixturesRoot, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  // 人类可读的夹具说明
  writeFileSync(
    join(fixturesRoot, 'README.md'),
    [
      '# 数据夹具',
      '',
      '本目录是快照库演示与自动验证使用的自带素材，由 scripts/make-fixtures.ts 确定性生成',
      '（运行 npm run fixtures 可重建）。',
      '',
      '- `studio-v1/`：第一组定稿素材（项目配置、脚本、镜头帧、logo）。',
      '- `studio-v2/`：修订版；`scenes/shot01/frame_002.dat` 与 `assets/logo.dat` 和 v1 字节完全相同（跨版本去重），',
      '  并新增 `scenes/shot02/frame_001.dat`、重绘 `frame_001.dat`。',
      '- `studio-v3/`：结尾终版，内容与 v1/v2 不相交。',
      '- `duplicate-demo/`：两个不同相对路径下的字节完全相同文件（跨路径去重）。',
      '- `manifest.json`：每个文件的相对路径、sha256、字节数，供验证脚本核对。',
      '',
      '所有文件均为普通文件；`.dat` 内是带可读头部的确定性字节，模拟动画帧素材。',
      '',
    ].join('\n'),
    'utf8',
  );

  // 简单自检：重复文件确实同哈希
  const dup = (manifest.duplicateDemo as { files: Array<{ path: string; hash: string }> }).files;
  const h1 = dup.find((f) => f.path === 'team-a/identical-frame.dat')!.hash;
  const h2 = dup.find((f) => f.path === 'team-b/identical-frame.dat')!.hash;
  if (h1 !== h2) throw new Error('夹具自检失败：重复文件哈希不一致');

  const fileCount = (dir: string): number => {
    let n = 0;
    const stack = [dir];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const e of readdirSync(cur, { withFileTypes: true })) {
        if (e.isDirectory()) stack.push(join(cur, e.name));
        else if (e.isFile()) n++;
      }
    }
    return n;
  };
  console.log(`夹具已生成到 ${fixturesRoot}`);
  for (const name of [...Object.keys(versions), 'duplicate-demo']) {
    console.log(`  ${name}: ${fileCount(join(fixturesRoot, name))} 个文件`);
  }
  console.log(`  manifest.json 已写入；跨路径重复哈希自检通过 (${h1.slice(0, 16)}…)`);
}

main();
