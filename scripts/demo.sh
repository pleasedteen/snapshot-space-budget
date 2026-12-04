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
OUT_DIR="$ROOT_DIR/demo-output"
TASK_LIB="$ROOT_DIR/demo-tasks"
TASK_OUT="$ROOT_DIR/demo-task-output"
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

rm -rf "$MAIN_LIB" "$CAP_LIB" "$OUT_DIR" "$TASK_LIB" "$TASK_OUT"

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
say '第三幕 · 可续跑大版本恢复任务：固定目标 → 中途强杀 → GC 保护 → 续跑复用 → 发布重试 → 取消'
# ---------------------------------------------------------------------------
mkdir -p "$TASK_OUT"
"${CLI[@]}" init --root "$TASK_LIB" --history-capacity 1GiB --ingest-peak 1GiB >/dev/null
"${CLI[@]}" save --root "$TASK_LIB" fixtures/studio-v1 -m '大版本 v1（任务固定对象）' >/dev/null
ok '任务库已保存 fixtures/studio-v1 为 #1（5 个文件 / 1680 B）'

say 'task start --kill-after-files 2：进程写完并校验 2 个文件后被强杀（模拟 kill -9 / 断电）'
set +e
"${CLI[@]}" task start --root "$TASK_LIB" 1 "$TASK_OUT/major-v1" \
  --id demo-major --kill-after-files 2 --json >"$TASK_OUT/kill-start.json" 2>"$TASK_OUT/kill-start.err"
kill_rc=$?
set -e
if [[ $kill_rc -eq 137 ]]; then
  ok '故障进程如预期被 SIGKILL（shell 观测退出码 137）；task.json 与 2 个已校验工作文件保留'
else
  echo "期望故障进程退出码 137，实际 $kill_rc" >&2
  cat "$TASK_OUT/kill-start.json" "$TASK_OUT/kill-start.err" >&2 || true
  exit 1
fi

say '查看任务：仍为 active，固定 #1 与目标路径，进度 2/5，残留 run.lock 指向已死 PID'
"${CLI[@]}" task list --root "$TASK_LIB"

say '强杀后运行 GC：active 任务固定的载荷是 GC 根，#1 的载荷一份不删'
"${CLI[@]}" gc --root "$TASK_LIB"

say '按任务身份续跑：已写入且重新校验通过的 2 个文件被复用，其余 3 份补齐后一次性发布'
"${CLI[@]}" task resume --root "$TASK_LIB" demo-major --json
if diff -r fixtures/studio-v1 "$TASK_OUT/major-v1" >/dev/null; then
  ok '续跑发布目录与 fixtures/studio-v1 的相对路径和字节逐字节一致'
else
  echo '任务续跑输出与夹具比对失败' >&2; exit 1
fi

say '发布后再次重试同一任务：返回固化的原成功结果（idempotentReplay），原输出不被改动'
"${CLI[@]}" task resume --root "$TASK_LIB" demo-major --json
diff -r fixtures/studio-v1 "$TASK_OUT/major-v1" >/dev/null && ok '重试后原输出目录仍与 fixtures/studio-v1 一致'

say '再制造一个中途强杀的任务并取消：cancel 清理 work 暂存、解除该任务的 GC 保护'
set +e
"${CLI[@]}" task start --root "$TASK_LIB" 1 "$TASK_OUT/cancelled-task" \
  --id demo-cancel --kill-after-files 1 --json >/dev/null 2>&1
cancel_kill_rc=$?
set -e
if [[ $cancel_kill_rc -ne 137 ]]; then
  echo "取消演示的前置强杀失败，退出码 $cancel_kill_rc" >&2; exit 1
fi
"${CLI[@]}" task cancel --root "$TASK_LIB" demo-cancel
"${CLI[@]}" task list --root "$TASK_LIB"
note '取消后任务为 cancelled、work 已清理；“取消后 GC 回收专属载荷、仍被其他任务引用的共享载荷保留”的精确断言见 npm run verify 场景 7'

# ---------------------------------------------------------------------------
printf '\n%s演示完成。%s\n' "$C_GREEN" "$C_RESET"
cat <<EOF
  主库（完整四版本）:   $MAIN_LIB
  容量治理库:           $CAP_LIB
  恢复输出:             $OUT_DIR
  可续跑任务库/输出:    $TASK_LIB  /  $TASK_OUT
  自动化断言验证:       npm run verify   （192 项断言，本机约 35 秒，要求 < 80 秒；场景 6/7 为任务契约）
  重新生成夹具:         npm run fixtures
  命令帮助:             node --import tsx src/cli.ts help
EOF
