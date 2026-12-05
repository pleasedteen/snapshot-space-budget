#!/usr/bin/env bash
# =============================================================================
# 动画工作室本地快照库 —— 本机引导演示
# 使用仓库自带 fixtures/ 数据夹具，演示：
#   第一幕：初始化 → 保存三个定稿版本 + 跨路径重复树 → 列表 → 容量账
#           → 字节级恢复 → 完整性校验 → GC
#   第二幕：小历史容量下的最旧版本淘汰、未回收载荷记账、GC、淘汰版本拒绝新恢复
# 所有命令都是独立进程；完整断言式验证见 `npm run verify`。
# =============================================================================
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT_DIR="$PWD"
MAIN_LIB="$ROOT_DIR/demo-library"
CAP_LIB="$ROOT_DIR/demo-capacity"
PAUSE_LIB="$ROOT_DIR/demo-pause"
PAUSE_DIR="$ROOT_DIR/demo-pause-src"
OUT_DIR="$ROOT_DIR/demo-output"
CLI=(node --import tsx src/cli.ts)

# 颜色（输出被重定向到文件时自动关闭）
if [[ -t 1 ]]; then
  C_CYAN=$'\033[1;36m'; C_GREEN=$'\033[1;32m'; C_YELLOW=$'\033[1;33m'; C_RESET=$'\033[0m'
else
  C_CYAN=''; C_GREEN=''; C_YELLOW=''; C_RESET=''
fi

say() { printf '\n%s━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n▶ %s%s\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━%s\n' "$C_CYAN" "$*" "$C_RESET"; }
ok()  { printf '%s✔ %s%s\n' "$C_GREEN" "$*" "$C_RESET"; }
note(){ printf '%sℹ %s%s\n' "$C_YELLOW" "$*" "$C_RESET"; }

rm -rf "$MAIN_LIB" "$CAP_LIB" "$OUT_DIR" "$PAUSE_LIB" "$PAUSE_DIR"

# ---------------------------------------------------------------------------
say '第零幕 · 并发与暂停：一个保存暂停时，另一个保存仍可在同一峰值额度内提交'
# ---------------------------------------------------------------------------
note '峰值 4000B；A 树写到第 1 个文件后暂停（不持锁），B 树在此期间读取源、写入并提交'
mkdir -p "$PAUSE_DIR/a" "$PAUSE_DIR/b"
# A：3 个 400B 文件；B：1 个 400B 文件（内容不同）
: > "$PAUSE_DIR/a/a1.bin"
for i in 0 1 2; do head -c 400 /dev/urandom > "$PAUSE_DIR/a/f$i.bin"; done
head -c 400 /dev/urandom > "$PAUSE_DIR/b/b.bin"
BARRIER="$PAUSE_DIR/release"
rm -f "$BARRIER"

"${CLI[@]}" init --root "$PAUSE_LIB" --history-capacity 1MiB --ingest-peak 4000
"${CLI[@]}" save --root "$PAUSE_LIB" "$PAUSE_DIR/a" -m '暂停的 A' \
  --pause-after-bytes 400 --pause-barrier "$BARRIER" --pause-ms 20000 --json > "$PAUSE_DIR/a.out" &
A_PID=$!
# 等到 A 落盘 ≥400B 暂存
for _ in $(seq 1 60); do
  staged=$(du -sb "$PAUSE_LIB/staging" 2>/dev/null | cut -f1 || echo 0)
  [[ "${staged:-0}" -ge 400 ]] && break
  sleep 0.1
done
note 'A 已暂停；此时另一进程保存 B（它会与 A 共用同一个 ingestPeak）'
"${CLI[@]}" save --root "$PAUSE_LIB" "$PAUSE_DIR/b" -m '暂停期间提交的 B' --json > "$PAUSE_DIR/b.out"
ok "B 在 A 恢复之前已提交：$(grep -o '"seq": *[0-9]*' "$PAUSE_DIR/b.out" | head -1)"
note '放行 A，让它继续写完剩余文件并提交'
: > "$BARRIER"
wait "$A_PID"
ok "A 放行后提交：$(grep -o '"seq": *[0-9]*' "$PAUSE_DIR/a.out" | head -1)"
"${CLI[@]}" list --root "$PAUSE_LIB"

# ---------------------------------------------------------------------------
say '第一幕 · 常规归档：自带夹具的保存 / 去重 / 列表 / 恢复 / 校验 / 回收'
# ---------------------------------------------------------------------------
"${CLI[@]}" init --root "$MAIN_LIB" --history-capacity 64MiB --ingest-peak 128MiB

say '保存 fixtures/studio-v1（第一组定稿素材，5 个普通文件）'
"${CLI[@]}" save --root "$MAIN_LIB" fixtures/studio-v1 -m 'v1 开场镜头定稿'

say '保存 fixtures/studio-v2（修订版；frame_002 与 logo 与 v1 字节相同 → 跨版本复用）'
"${CLI[@]}" save --root "$MAIN_LIB" fixtures/studio-v2 -m 'v2 修订并新增 shot02'

say '保存 fixtures/studio-v3（结尾终版，内容不相交）'
"${CLI[@]}" save --root "$MAIN_LIB" fixtures/studio-v3 -m 'v3 结尾终版'

say '保存 fixtures/duplicate-demo（两个路径下字节完全相同 → 跨路径只存一份载荷）'
"${CLI[@]}" save --root "$MAIN_LIB" fixtures/duplicate-demo -m '跨路径相同内容'

say '列出当前可见的已提交版本'
"${CLI[@]}" list --root "$MAIN_LIB"

say '查看两套容量账（历史去重 / 入库峰值 / 载荷分类）'
"${CLI[@]}" stats --root "$MAIN_LIB"

say '恢复 v2 到新目录 demo-output/restored-v2，并与夹具逐字节比对'
"${CLI[@]}" restore --root "$MAIN_LIB" '2' "$OUT_DIR/restored-v2"
if diff -r fixtures/studio-v2 "$OUT_DIR/restored-v2" >/dev/null; then
  ok 'diff -r 一致：恢复目录与 fixtures/studio-v2 的相对路径和字节完全相同'
else
  echo '恢复内容比对失败' >&2; exit 1
fi

say '恢复最新版本（latest = #4 跨路径重复树）'
"${CLI[@]}" restore --root "$MAIN_LIB" latest "$OUT_DIR/restored-latest"
diff -r fixtures/duplicate-demo "$OUT_DIR/restored-latest" >/dev/null && ok 'latest 恢复与 duplicate-demo 一致'

say '全库完整性校验（重算每个载荷 sha256 并核对可见引用）'
"${CLI[@]}" check --root "$MAIN_LIB"

say '垃圾回收（本库所有载荷均被可见版本引用，预计 0 回收）'
"${CLI[@]}" gc --root "$MAIN_LIB"

# ---------------------------------------------------------------------------
say '第二幕 · 容量治理：historyCapacity=3000B，观察最旧版本最小淘汰与 GC 记账'
# ---------------------------------------------------------------------------
note '夹具字节数：v1=1680B，v2 自身=2674B，v3 自身=2541B；v1∪v2 去重=3614B，v2∪v3=5215B'
"${CLI[@]}" init --root "$CAP_LIB" --history-capacity 3000 --ingest-peak 100000

"${CLI[@]}" save --root "$CAP_LIB" fixtures/studio-v1 -m 'v1' >/dev/null
ok 'v1(#1) 保存：1680B ≤ 3000B'

say '保存 v2：v1+v2 去重 3614B > 3000B → 从最旧起淘汰 #1，v2 自身 2674B 合格（仅淘汰 1 个）'
"${CLI[@]}" save --root "$CAP_LIB" fixtures/studio-v2 -m 'v2'

say '保存 v3：v2+v3 去重 5215B > 3000B → 淘汰 #2，v3 自身 2541B 合格'
"${CLI[@]}" save --root "$CAP_LIB" fixtures/studio-v3 -m 'v3'

say '当前列表只剩 #3（新版本与淘汰在同一次元数据原子发布中生效）'
"${CLI[@]}" list --root "$CAP_LIB"

say '容量账：被淘汰的 #1/#2 载荷尚未回收，仍计入内容区（入库峰值口径）'
"${CLI[@]}" stats --root "$CAP_LIB"

say '对已淘汰的 #1 新发起恢复 → 按当前列表选择版本，应被拒绝（退出码 4）'
if "${CLI[@]}" restore --root "$CAP_LIB" '1' "$OUT_DIR/cap-restore-evicted" 2>&1; then
  echo '错误：已淘汰版本竟然恢复成功' >&2; exit 1
else
  ok '如预期拒绝：版本 #1 已不在当前可见列表'
fi

say '执行 GC：回收 #1/#2 不再被引用的载荷（注意与 v2 共享的 2 份载荷曾在淘汰 #1 时保留）'
"${CLI[@]}" gc --root "$CAP_LIB"

say 'GC 后容量账：内容区只剩可见 #3 的去重字节'
"${CLI[@]}" stats --root "$CAP_LIB"

say '恢复当前 #3 验证完好'
"${CLI[@]}" restore --root "$CAP_LIB" '3' "$OUT_DIR/cap-restore-v3"
diff -r fixtures/studio-v3 "$OUT_DIR/cap-restore-v3" >/dev/null && ok '#3 恢复与 fixtures/studio-v3 一致'

# ---------------------------------------------------------------------------
printf '\n%s演示完成。%s\n' "$C_GREEN" "$C_RESET"
cat <<EOF
  主库（完整四版本）: $MAIN_LIB
  并发/暂停库:        $PAUSE_LIB
  容量治理库:         $CAP_LIB
  恢复输出:           $OUT_DIR
  自动化断言验证:     npm run verify   （137 项断言，本机约 28 秒，要求 < 80 秒）
  重新生成夹具:       npm run fixtures
  命令帮助:           node --import tsx src/cli.ts help
EOF
