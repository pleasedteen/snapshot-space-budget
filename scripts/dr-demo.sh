#!/usr/bin/env bash
# =============================================================================
# 动画工作室快照库 —— 本地灾备（DR）讲解演示
#
# 演示题目核心契约：
#   1. 一份只读基线承载共用的 4 MiB 素材；
#   2. 连续三次保存各替换一个 64 KiB 文件 → 每次保存一批，三批含清单合计 ≤ 256 KiB；
#   3. 暂停接收期间保存/淘汰/GC 照常，恢复后补齐；
#   4. 删掉工作库后，仅凭基线 + 已收到批次恢复到最后完整批；
#      末批被截断（传输中断）时自动落到上一完整批；
#   5. 从启动恢复到首次列出正确版本 ≤ 3 秒；列表/淘汰/字节一致。
#
# 完整 132 项断言见: npm run verify:dr
# =============================================================================
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT_DIR="$PWD"
WORK="$ROOT_DIR/dr-demo-work"
CLI=(node --import tsx src/cli.ts)

if [[ -t 1 ]]; then
  C_CYAN=$'\033[1;36m'; C_GREEN=$'\033[1;32m'; C_YELLOW=$'\033[1;33m'; C_RED=$'\033[1;31m'; C_RESET=$'\033[0m'
else
  C_CYAN=''; C_GREEN=''; C_YELLOW=''; C_RED=''; C_RESET=''
fi
say()  { printf '\n%s━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n▶ %s%s\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━%s\n' "$C_CYAN" "$*" "$C_RESET"; }
ok()   { printf '%s✔ %s%s\n' "$C_GREEN" "$*" "$C_RESET"; }
note() { printf '%sℹ %s%s\n' "$C_YELLOW" "$*" "$C_RESET"; }
bad()  { printf '%s✗ %s%s\n' "$C_RED" "$*" "$C_RESET" >&2; }

rm -rf "$WORK"
mkdir -p "$WORK"
LIB="$WORK/work-lib"
DR="$WORK/dr-store"
TREES="$WORK/trees"

# ---------------------------------------------------------------------------
say '步骤 0 · 确定性生成素材：4 MiB 共用素材 + 每版一个 64 KiB 替换文件'
# ---------------------------------------------------------------------------
node - "$TREES" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const root = process.argv[2];
function block(seed, size) {
  const b = Buffer.alloc(size);
  let s = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i++) {
    s ^= (s << 13) >>> 0; s ^= s >>> 17; s ^= (s << 5) >>> 0; s >>>= 0;
    b[i] = s & 0xff;
  }
  return b;
}
const shared = Buffer.alloc(4 * 1024 * 1024);
block(0x4d494234, 65536).copy(shared, 0);
for (let off = 65536; off < shared.length; off += 65536) block(0x4d494234, 65536).copy(shared, off);
const project = Buffer.from(JSON.stringify({ project: 'animation-studio', shared: 'assets/shared.dat' }, null, 2));
for (let i = 1; i <= 4; i++) {
  const dir = path.join(root, `v${i}`, 'assets');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'shared.dat'), shared);
  fs.writeFileSync(path.join(dir, 'edit.dat'), block(100 + i, 64 * 1024));
  fs.writeFileSync(path.join(root, `v${i}`, 'project.json'), project);
}
console.log('  已生成 trees/v1..v4：shared.dat 各 4 MiB（同字节），edit.dat 每版 64 KiB（内容不同）');
NODE

# ---------------------------------------------------------------------------
say '步骤 1 · 初始化工作库并保存基线版本 #1（4 MiB 共用素材随首次保存入库）'
# ---------------------------------------------------------------------------
"${CLI[@]}" init -r "$LIB" --history-capacity 1GiB --ingest-peak 1GiB >/dev/null
"${CLI[@]}" save -r "$LIB" "$TREES/v1" -m 'v1：4MiB 共用素材 + 首个 64KiB 编辑文件' --json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);console.log(`  保存 #${r.seq}：${r.fileCount} 文件，新增载荷 ${r.newBlobs} 份`);})'

say '步骤 2 · 建立只读基线（4 MiB 共用素材只传送/保存这一次）'
"${CLI[@]}" dr baseline -r "$LIB" --dr "$DR" --json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);console.log(`  基线 ${r.baselineId} 覆盖 #${r.baselineSeq}：载荷 ${r.blobCount} 份 / ${(r.blobBytes/1024/1024).toFixed(2)} MiB，只读=${r.readOnly}`);})'
stat -c '  基线清单权限位: %a' "$DR/baseline/baseline.json"

# ---------------------------------------------------------------------------
say '步骤 3 · 连续三次保存，每次替换一个 64 KiB 文件 → 每次自动产出一批'
# ---------------------------------------------------------------------------
for i in 2 3 4; do
  "${CLI[@]}" save -r "$LIB" "$TREES/v$i" -m "第 $((i-1)) 次替换 64KiB（v$i）" --json \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);const d=r.dr;console.log(`  保存 #${r.seq} → 批次 #${d.seq}：容器 ${d.packageBytes} B，内嵌增量 ${d.payloadBytes} B（${d.embeddedBlobs} 份），复用基线材料 ${d.reusedFromMaterial} 份`);})'
done

TRANSFER_BYTES=$(find "$DR/batches" -maxdepth 1 -name '*.batch' -type f -printf '%s\n' | awk '{s+=$1} END {print s}')
TRANSFER_KIB=$(awk -v b="$TRANSFER_BYTES" 'BEGIN{printf "%.1f", b/1024}')
ok "三批含清单合计传送 = ${TRANSFER_BYTES} B ≈ ${TRANSFER_KIB} KiB（契约上限 256 KiB）"
if [[ "$TRANSFER_BYTES" -gt 262144 ]]; then bad '传送量超过 256 KiB'; exit 1; fi

"${CLI[@]}" dr status --dr "$DR" | sed 's/^/  /'

# ---------------------------------------------------------------------------
say '步骤 4 · 暂停接收期间再做一次带淘汰的保存 + GC（工作侧不受影响）'
# ---------------------------------------------------------------------------
CAPLIB="$WORK/cap-lib"; CAPDR="$WORK/cap-dr"
"${CLI[@]}" init -r "$CAPLIB" --history-capacity 220 --ingest-peak 1GiB >/dev/null
A="$WORK/cap-v1"; B="$WORK/cap-v2"; C="$WORK/cap-v3"
node - "$A" "$B" "$C" <<'NODE'
const fs=require('node:fs'),path=require('node:path');
function w(f,size,seed){const b=Buffer.alloc(size);let s=(seed*2654435761)>>>0||1;for(let i=0;i<size;i++){s^=(s<<13)>>>0;s^=s>>>17;s^=(s<<5)>>>0;s>>>=0;b[i]=s&255;}fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,b);}
const [,,A,B,C]=process.argv;
w(path.join(A,'shared.bin'),100,11); w(path.join(A,'v1-only.bin'),100,12);
fs.mkdirSync(B,{recursive:true}); fs.copyFileSync(path.join(A,'shared.bin'),path.join(B,'shared.bin')); w(path.join(B,'v2-only.bin'),120,23);
fs.mkdirSync(C,{recursive:true}); fs.copyFileSync(path.join(A,'shared.bin'),path.join(C,'shared.bin')); w(path.join(C,'v3-only.bin'),90,24);
NODE
"${CLI[@]}" save -r "$CAPLIB" "$A" -m 'cap v1' >/dev/null
"${CLI[@]}" dr baseline -r "$CAPLIB" --dr "$CAPDR" >/dev/null
"${CLI[@]}" dr pause --dr "$CAPDR" >/dev/null
note '接收已暂停；此时保存 #2（淘汰 #1）、GC 回收 100B、保存 #3（淘汰 #2）、再 GC（回收 120B）全部完成'
"${CLI[@]}" save -r "$CAPLIB" "$B" -m 'cap v2' --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);console.log(`  暂停中保存 #${r.seq}，淘汰 [#${r.evicted.map(e=>e.seq).join(",")}]，批次 ok=${r.dr.ok}`);})'
"${CLI[@]}" gc -r "$CAPLIB" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);console.log(`  GC 回收 ${r.removedBlobs} 份 / ${r.removedBlobBytes} B`);})'
"${CLI[@]}" save -r "$CAPLIB" "$C" -m 'cap v3' --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);console.log(`  暂停中保存 #${r.seq}，淘汰 [#${r.evicted.map(e=>e.seq).join(",")}]，批次 ok=${r.dr.ok}`);})'
"${CLI[@]}" gc -r "$CAPLIB" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);console.log(`  GC 回收 ${r.removedBlobs} 份 / ${r.removedBlobBytes} B`);})'
"${CLI[@]}" dr resume --dr "$CAPDR" >/dev/null
"${CLI[@]}" dr receive --dr "$CAPDR" --to "$WORK/cap-replica" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);console.log(`  恢复接收并补齐批次 [${r.appliedSeqs.join(",")}] → 恢复点 #${r.recoveredSeq}；列表 [${r.versions.map(v=>"#"+v.seq).join(",")}]；淘汰审计 ${r.evictions.length} 条`);})'

# ---------------------------------------------------------------------------
say '步骤 5 · 末批传输中断：截断第 4 批（#4）→ 恢复必须停在最后完整批 #3'
# ---------------------------------------------------------------------------
BATCH4=$(find "$DR/batches" -maxdepth 1 -name '000004-*.batch' -type f | head -1)
SIZE4=$(stat -c '%s' "$BATCH4")
truncate -s $((SIZE4 / 2)) "$BATCH4"
note "已把末批 $(basename "$BATCH4") 截断到一半（模拟传输中断）"
"${CLI[@]}" dr recover --dr "$DR" --to "$WORK/rec-partial" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);console.log(`  部分恢复点 #${r.recoveredSeq}（应用 [${r.appliedSeqs.join(",")}]）；末批诊断: #${r.incomplete?.seq} ${r.incomplete?.reason}`);})'
"${CLI[@]}" list -r "$WORK/rec-partial" | sed 's/^/  /'

say '步骤 6 · 重新收齐末批（collect 重产）→ 全量恢复；随后删除工作库，仅凭材料恢复并计时'
# ---------------------------------------------------------------------------
rm -f "$BATCH4"
"${CLI[@]}" dr collect -r "$LIB" --dr "$DR" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);console.log(`  重产批次: [${r.emitted.map(e=>"#"+e.seq).join(",")}]`);})'
rm -rf "$LIB"
note "工作库 $LIB 已删除（模拟整库丢失）；灾备材料目录 $DR 完好"

T0=$(date +%s%3N)
"${CLI[@]}" dr recover --dr "$DR" --to "$WORK/recovered" --json > "$WORK/recover.json"
T1=$(date +%s%3N)
"${CLI[@]}" list -r "$WORK/recovered" --json > "$WORK/list.json"
T2=$(date +%s%3N)
node -e 'const r=require(process.argv[1]);console.log(`  恢复结果: 恢复点 #${r.recoveredSeq}，应用批次 [${r.appliedSeqs.join(",")}]，核心耗时 ${r.elapsedMs} ms，版本 [${r.versions.map(v=>"#"+v.seq+":"+v.message).join(" | ")}]`);' "$WORK/recover.json"
node -e 'const l=require(process.argv[1]);const ok=JSON.stringify(l.versions.map(v=>v.seq))==="[1,2,3,4]";console.log(`  首次 list 正确版本序号: [${l.versions.map(v=>v.seq).join(",")}] ${ok?"✔":"✗"}`);if(!ok)process.exit(1);' "$WORK/list.json"
RECOVER_WALL=$((T1 - T0)); COMBINED=$((T2 - T0))
ok "单次 dr recover 整进程墙钟 ${RECOVER_WALL} ms；从恢复启动到首次 list 完成合计 ${COMBINED} ms（契约 ≤ 3000 ms）"
if [[ "$COMBINED" -gt 3000 ]]; then bad '恢复到首次列表超过 3 秒'; exit 1; fi

say '步骤 7 · 字节级核对：从恢复库恢复 latest 并与原素材树 diff -r'
# ---------------------------------------------------------------------------
"${CLI[@]}" restore -r "$WORK/recovered" latest "$WORK/restored-latest" >/dev/null
if diff -r "$TREES/v4" "$WORK/restored-latest" >/dev/null; then
  ok 'diff -r 一致：恢复库 #4 的路径与字节（含 4 MiB 共用素材）与原始素材完全相同'
else
  bad '恢复字节不一致'; exit 1
fi
"${CLI[@]}" check -r "$WORK/recovered" >/dev/null && ok '恢复库 check 全部载荷 sha256 通过'

# 解除演示基线只读位，方便清理
chmod -R u+w "$DR/baseline" "$CAPDR/baseline" 2>/dev/null || true

printf '\n%s演示完成。%s\n' "$C_GREEN" "$C_RESET"
cat <<EOF
  演示工作目录: $WORK
  灾备材料:     $DR（baseline/ 只读基线 + batches/ 三批）
  恢复库:       $WORK/recovered（标准快照库，可继续 list/restore/gc）
  完整断言:      npm run verify:dr（132 项）
  常规库验证:   npm run verify（104 项）
EOF
