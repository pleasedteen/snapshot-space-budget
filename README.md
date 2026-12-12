# 动画工作室本地快照库（TypeScript + Node.js）

为动画工作室打造的**本地内容寻址快照库**：把每天定稿素材按相对路径保存为不可变版本，
列出已提交版本，把指定版本按**原路径、原字节**恢复到新目录，并回收不再使用的内容。
相同内容跨路径、跨版本只持久化一份载荷（sha256 内容寻址）。

- 纯 TypeScript 实现，**运行时零第三方依赖**（仅开发依赖 `typescript` / `tsx` / `@types/node`）。
- 保存、恢复、回收可由**不同操作系统进程**并发协作，靠原子元数据发布 + 文件锁 + 租约协调。
- 自带确定性数据夹具与 104 项端到端断言；一条命令在本机约 **18 秒**跑完验证（上限 80 秒）。
- **内置本地灾备（DR）**：一份只读基线 + 每次保存一个按序批次（增量内容寻址，共用大素材不重复传送），
  接收可暂停/补齐，工作库丢失后仅凭基线与材料恢复到最后完整批（末批中断也可）；
  另有 `scripts/verify-dr.ts` 的 **132 项灾备断言**（`npm run verify:dr`，约 19 秒）与 `bash scripts/dr-demo.sh` 讲解演示。

---

## 1. 一条命令完成安装与验证

```bash
npm install && npm run verify
```

`npm run verify` 先做 `tsc --noEmit` 类型检查，再运行 `scripts/verify.ts`：
它会在 `verify-work/` 下自动建库、生成精确字节的测试素材，并以**独立子进程**调用 CLI，
覆盖全部需求契约。结尾输出：

```
验证结果：通过 104 项，失败 0 项，耗时 17.3s（要求 < 80s）
全部断言通过 ✅  快照库的保存/列表/恢复/淘汰/峰值/GC/多进程/损坏/崩溃契约均成立。
VERIFY PASSED
```

任一断言失败时脚本以非零码退出并打印失败项。也可以用 `npm test`（等价于 `npm run verify`）。

灾备契约（只读基线 / 分批收取 / 暂停补齐 / 丢库恢复 / 256 KiB 与 3 秒指标）由独立的
`npm run verify:dr`（`scripts/verify-dr.ts`，132 项真实子进程断言）覆盖；
带讲解与实测数字的演示见 `npm run demo:dr`（`scripts/dr-demo.sh`）。

> 环境：Node.js ≥ 20.19（开发与验证使用 Node 22），Linux/macOS。无需网络服务、无需数据库。

## 2. 本机演示（带讲解的完整流程）

```bash
npm run demo
```

演示脚本 `scripts/demo.sh` 使用 `fixtures/` 自带素材，在仓库内生成：

- `demo-library/`：四个版本（三组定稿 + 一组跨路径重复），展示去重、列表、字节级恢复、`check`、`gc`；
- `demo-capacity/`：`historyCapacity=3000B` 的容量治理剧场，展示最旧版本最小淘汰、
  “已淘汰未回收载荷仍计入入库峰值”、GC 回收、对已淘汰版本的新恢复被拒绝；
- `demo-output/`：恢复出来的目录（脚本用 `diff -r` 证明与夹具逐字节一致）。

演示的完整真实输出见运行结果；关键账本示例（容量剧场 GC 前）：

```
历史容量: 2.5 KiB / 2.9 KiB（84.7%）
入库峰值: 内容区 6.0 KiB / 97.7 KiB
  ├ 正式载荷 14 份 / 6.0 KiB（可见版本引用 2.5 KiB；租约固定 0 B；可回收垃圾 3.5 KiB / 9 份）
  └ 落盘暂存 0 个 / 0 B（计入入库峰值）
```

## 3. 命令手册

所有命令都接受 `-r, --root <库目录>`（也可用环境变量 `SNAPSHOT_LIBRARY`），
大部分命令支持 `--json` 输出。直接运行推荐：

```bash
node --import tsx src/cli.ts <命令> [参数]     # 或 npx tsx src/cli.ts <命令>
```

交互式使用也可以 `npm run cli -- <命令> ...`（npm 会打印脚本头，做 JSON 管道时请用上面的直接调用，
或加 `npm run --silent cli -- ...`）。

| 命令 | 作用 |
| --- | --- |
| `init --root <dir> [--history-capacity <大小>] [--ingest-peak <大小>]` | 初始化库；容量可分别配置，默认各 100 MiB / 200 MiB |
| `save <源目录> -m <说明> [--fault ...]` | 递归保存源目录中的**普通文件**（忽略符号链接等），按相对路径建新版本 |
| `list` / `ls` | 列出当前**可见**版本（序号、时间、说明、文件数/字节、ID）与淘汰审计摘要 |
| `restore <版本> <新目标目录> [--hold-ms N] [--hold-barrier <文件>]` | 恢复版本到不存在的新目录；版本选择器：`latest`、`1`/`v1`、版本 ID 前缀 |
| `gc [--dry-run]` | 回收无主载荷与崩溃残留暂存；`--dry-run` 只报告不删除 |
| `leases` | 查看跨进程租约（暂停的恢复、进行中的保存，含 PID 存活状态） |
| `stats` | 两套容量账与载荷分类（可见引用 / 租约固定 / 可回收垃圾 / 暂存） |
| `check` | 重算 `blobs/` 全部载荷 sha256 并核对可见引用；损坏时退出码 3 |
| `config [--history-capacity <大小>] [--ingest-peak <大小>]` | 查看或在线调整容量配置 |
| `dr baseline/collect/pause/resume/receive/recover/status/verify` | **本地灾备**：只读基线、每保存一批、暂停/补齐接收、丢库恢复、批次账与完整性（详见 §12） |
| `help` | 内置帮助 |

容量写法：纯数字按字节；`K/KB/KiB`、`M/MB/MiB`、`G/GB/GiB` 按 1024 进制，例如 `--history-capacity 20KB`。

### 典型手工流程

```bash
# 1) 建库（历史最多保留 20 MiB 去重内容；单次入库内容区峰值 64 MiB）
npx tsx src/cli.ts init -r ./studio-library \
  --history-capacity 20MiB --ingest-peak 64MiB

# 2) 每天定稿后归档（源目录在库外，不计入任何容量账）
npx tsx src/cli.ts save -r ./studio-library ./deliverables/2026-12-04 \
  -m '12月4日定稿：镜头01-03'

# 3) 查看版本与容量
npx tsx src/cli.ts list  -r ./studio-library
npx tsx src/cli.ts stats -r ./studio-library

# 4) 把某个版本恢复到新目录（路径与字节与归档时一致）
npx tsx src/cli.ts restore -r ./studio-library '3' ./restore/2026-12-04-v3

# 5) 回收已淘汰且无人引用的载荷
npx tsx src/cli.ts gc -r ./studio-library

# 6) 随时校验完整性
npx tsx src/cli.ts check -r ./studio-library
```

## 4. 自带数据夹具

`fixtures/` 由 `scripts/make-fixtures.ts` **确定性生成**（`npm run fixtures` 可重建），
`fixtures/manifest.json` 记录每个文件的相对路径、sha256、字节数：

- `studio-v1/`：5 个文件（`project.json`、脚本、两个镜头帧、logo）；
- `studio-v2/`：6 个文件；`scenes/shot01/frame_002.dat` 与 `assets/logo.dat`
  和 v1 **字节完全相同**（跨版本去重），`frame_001.dat` 为重绘，新增 `shot02`；
- `studio-v3/`：5 个文件的结尾终版，与 v1/v2 内容不相交；
- `duplicate-demo/`：`team-a/` 与 `team-b/` 下两个同字节文件（跨路径去重）。

验证脚本另外在 `verify-work/` 下用精确字节数（50/60/120/140/400 B 等）合成素材，
以便对容量边界做确定性断言。

## 5. 容量模型（题目核心语义）

库内内容区布局：

```
<root>/
  library.json          # 唯一元数据：配置、可见版本、淘汰审计、租约（原子 rename 发布）
  locks/meta.lock       # 元数据读-改-写互斥（O_EXCL + PID 存活性接管）
  locks/save.lock       # 保存全程串行化
  blobs/ab/<sha256>     # 内容寻址载荷，两级分片；原始字节原样落盘
  staging/<saveId>/…    # 本次保存的落盘暂存副本
```

### 5.1 历史容量 `historyCapacity`（逻辑保留策略）

- 口径：**所有当前可见版本引用的哈希去重后字节之和**（同一内容跨路径/跨版本只算一次）。
- 新版本保存时，把「当前可见版本 + 新版本」按哈希去重计字节：
  - 不超容量 → 不淘汰；
  - 超限 → 按**最旧版本优先**逐个淘汰，每淘汰一个就用剩余版本 + 新版本重算，
    首次满足即停 —— 得到的是满足容量的**最少版本前缀**；
  - 淘汰掉全部旧版本后只剩新版本仍超限 → 保存失败（`HISTORY_EXCEEDED`，退出码 2）。
- 淘汰只是把版本从 `versions` 移到 `evictions` 审计日志；其载荷**不立即删除**。

### 5.2 入库峰值 `ingestPeak`（保存全程的物理磁盘上限）

- 口径：保存过程中库内容区 `blobs/` + `staging/` 上**每个物理副本按原始字节数**求和，
  明确包含：正式去重载荷、落盘暂存副本、**已淘汰但尚未 GC 的载荷**、崩溃残留暂存。
- 不计入：源目录、恢复输出目录（恢复临时目录建在目标同级、库外）、`library.json` 与锁等元数据。
- 每个源文件在写暂存前做预检：`scanContent().contentTotal + 源文件字节 ≤ ingestPeak`，
  越界立即以 `PEAK_EXCEEDED`（退出码 2）中止；由于暂存是原样字节复制，写入量恰为预检大小。
- 保存失败时：版本元数据从未被修改（新版本与淘汰只在最后一次原子发布中写入），
  暂存目录与保存租约被清理，**原有版本全部保留**；已提升的载荷只可能出现在规划通过之后，
  而历史规划在提升之前完成，因此容量类失败不会产生新载荷孤儿。

两套容量相互独立：验证场景 2 精确演示了
「峰值不足先失败 → GC 回收淘汰载荷 → 峰值放行 → 又被历史容量拒绝（新版本自身过大）
→ 调小淘汰后成功」的完整链条。

### 5.3 原子可见性

提交在 `withMetaLock` 内完成「读最新元数据 → 追加新版本 → 移除被淘汰版本 →
写淘汰审计 → 撤销保存租约 → 写临时文件 → `rename` 原子替换 `library.json`」。
其他进程读到的永远是旧完整状态或新完整状态，**新版本与本次淘汰同时生效**。

## 6. 多进程协作与租约

`save` / `restore` / `gc` 都是无守护的短进程，可由不同终端/脚本同时启动：

- **保存之间**用 `locks/save.lock` 串行；文件 I/O 不持有元数据锁。
- **恢复**在元数据事务内解析当前版本并写入一条 `restore` 租约，租约携带该版本
  **完整文件清单（路径/哈希/大小）**。随后恢复可在任意点暂停（`--hold-ms`/`--hold-barrier`，
  验证用屏障做确定性同步），期间不持有任何长锁。
- **GC 的根集合** = 所有可见版本引用的哈希 ∪ 所有活跃租约（save/restore）固定的哈希。
  因此：
  - 暂停恢复所固定的版本即使已被别的进程淘汰，其载荷也不会被 GC 删除，
    已开始的恢复仍能读完并发布；
  - 暂停期间容量允许的保存与 GC 照常完成（验证场景 3 实测：暂停中完成两次保存、两次 GC，
    GC 精确回收了无主的 90B，却保留了租约 pinned 的 80B）；
  - 新发起的恢复只按**当前** `versions` 列表选择，已淘汰版本返回 `VERSION_NOT_FOUND`（码 4）。
- **崩溃恢复**：锁文件与租约记录持有者 PID；获取锁/运行 GC 时发现 PID 已不存在
  （`process.kill(pid,0)` 判定）即接管锁、回收死租约。`kill -9` 后重新 `list`
  只能看到已完整提交的版本；崩溃遗留的孤儿载荷与暂存由下一次 `gc` 回收（验证场景 5）。

## 7. 损坏内容处理

- **保存复用前**：对 `blobs/<hash>` 重算 sha256 并核对大小；不通过则判定载荷损坏，
  不用它去重，而是删除坏文件并用本次源目录的完好字节重新落位（自愈），报告 `repairedBlobs`。
- **恢复时**：逐文件复制到目标同级临时目录并校验哈希/大小；收集**全部**损坏条目
  （含受影响的相对路径、期望/实际哈希与大小、缺失等原因）。
  只要有一个损坏：删除临时目录、抛出 `CORRUPT_CONTENT`（退出码 3），
  **目标目录不会被创建/发布**；其他完好版本的恢复不受影响。
- `check` 可对全库载荷做独立巡检（位翻转、截断、缺失均可发现）。
- 恢复发布使用同文件系统内的 `rename(tmpDir, target)`，要么完整出现，要么不存在。

## 8. 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功（`check` 全部通过） |
| 1 | 其他内部错误 |
| 2 | 容量不足：`PEAK_EXCEEDED` / `HISTORY_EXCEEDED`（原有版本保留） |
| 3 | 恢复检测到损坏（目标未发布）；或 `check` 发现完整性问题 |
| 4 | 参数/源目录/路径错误、版本不存在、目标目录已存在 |
| 5 | 库未初始化或元数据损坏 |
| 6 | 获取锁超时（可能有存活的长进程；崩溃残留锁会按 PID 自动接管） |
| 7 | 容量配置非法 |

`--json` 失败时 stdout 输出 `{"ok":false,"code":...,"message":...,"details":...}`。

## 9. 源码地图

```
src/
  cli.ts                 # 参数解析、命令分发、人类/JSON 输出、退出码
  core/
    types.ts             # 数据模型与 SnapshotError 错误码
    fs-util.ts           # 分块哈希/复制、容量解析与格式化、目录遍历、路径安全、PID/睡眠
    library.ts           # 库布局、library.json 原子读写、O_EXCL 跨进程锁、withMetaLock
    capacity.ts          # 历史去重账、入库峰值扫描、最小淘汰规划、分类 accounting
    integrity.ts          # 载荷 sha256+大小完整性校验
    save.ts              # 保存流水线（峰值预检→暂存哈希→容量规划→校验提升→原子提交）
    restore.ts           # 版本解析、恢复租约、校验复制、损坏报告、原子发布
    gc.ts                # 根集合回收、死租约 reap、暂存清理、dry-run
    leases.ts            # 租约失效判定与展示
    check.ts             # 全库完整性巡检
    dr/
      format.ts          # 灾备区路径、批次二进制容器（魔数+长度帧+原始载荷+sha256尾）、巡检/抽取
      baseline.ts        # 只读基线创建/加载/校验、工作库 dr-link.json 关联、只读位
      batches.ts         # 一次保存→一批（跨批增量去重）、save 自动钩子、dr collect 补包
      receiver.ts        # 暂停标记、基线播种、按 seq 连续应用批次、末批中断前缀恢复
      status.ts          # dr status 传送账/连续性、dr verify 全材料校验
      cli.ts             # `dr` 命令组参数分发与人类/JSON 输出
scripts/
  make-fixtures.ts       # 确定性生成 fixtures/
  verify.ts              # 104 项端到端断言（真实子进程 + 故障注入 + 屏障暂停）
  verify-dr.ts           # 132 项灾备断言（256KiB/3s/暂停补齐/末批中断/丢库一致性）
  demo.sh                # 本机讲解演示（常规库）
  dr-demo.sh             # 灾备讲解演示（含实测传送字节与恢复耗时）
fixtures/                # 自带数据夹具 + manifest.json
```

## 10. 验证覆盖与需求对照

| 需求 | 验证位置（`scripts/verify.ts`） |
| --- | --- |
| 保存普通文件与相对路径、列出版本 | 场景 1 |
| 按原路径/字节恢复到新目录 | 场景 1、3、4、5 的 `diff`/字节比对 |
| 相同内容跨路径、跨版本共用一份载荷 | 场景 1（复用计数 + 哈希去重总数断言） |
| 历史容量按可见版本去重字节 | 场景 1、2 |
| 历史/峰值分别配置 | 场景 2（150/600 B 等精确值）、`demo.sh` |
| 峰值含暂存与已淘汰未回收载荷、按原始字节计 | 场景 2（340+400>600、740 明细） |
| 最少最旧淘汰 | 场景 2（含共享字节不减少的微场景） |
| 空间不足失败且旧版本全保留 | 场景 2（峰值/历史两类失败后列表不变） |
| 新版本与淘汰对其他进程同时生效 | 场景 3（暂停期间另一进程 `list`） |
| 保存/恢复/回收跨进程 | 全部场景均 spawn 独立 CLI 进程 |
| 恢复暂停时保存与回收仍完成 | 场景 3（屏障暂停 + 期间 2 保存 2 GC） |
| GC 保留可见版本与进行中保存/恢复内容 | 场景 3（pinned 80B 保留、无主 90B 回收） |
| 已淘汰版本的已开始恢复可读、新恢复按列表 | 场景 3（屏障放行后字节一致；随后码 4） |
| 损坏报告受影响文件、目标不发布、其他版本可恢复 | 场景 4 |
| 保存复用前校验完整性并自愈 | 场景 4（`repairedBlobs=1` 后 check 通过） |
| kill -9 后只见完整提交、残留可回收、锁可接管 | 场景 5（两种故障点） |
| 80 秒内跑完且输出可读 | 实测约 18–30 秒（含 `tsc` 与 npm 脚本启动） |

## 11. 设计取舍说明

- **元数据用单个原子 JSON 文件而非 SQLite**：本库规模是工作室每日若干版本、每版素材文件数有限，
  单文件 + 原子 rename 已能提供严格的跨进程提交可见性，且零依赖、可直接肉眼审计；
  载荷本身是不可变内容寻址文件，损坏与回收都可独立处理。若未来版本/文件量级显著增长，
  可把 `library.json` 的读写替换为 SQLite（接口已集中在 `library.ts`）。
- **保存串行化、恢复不持长锁**：归档是低频操作，`save.lock` 简单可靠；
  长耗时的恢复通过租约参与 GC 根集合，避免任何全局停顿。
- **不压缩载荷**：需求要求“每份副本按原始字节数计”且恢复按字节原样，内容寻址 + sha256
  已提供去重；压缩会使字节账与完整性口径复杂化，故载荷即原始字节。

## 12. 本地灾备（DR）：只读基线 + 按提交分批 + 断点恢复

在内容寻址快照库之上增加一条**本地灾备链路**：把工作库在某提交点固化为一份
**只读基线**，之后**每次成功保存对应一个按提交序号有序的批次**；接收端可以暂停，
暂停期间工作库的保存、淘汰、GC 全部照常，恢复接收后按序补齐漏收批次；
工作库整体丢失时，仅凭基线与已收到的批次材料即可把库重建到**最后一批完整提交**，
即使最后一批的传输中断（截断/半成品/进程被杀）也不受影响，且重建后的
**版本列表、淘汰审计结果、文件字节与原库逐项一致**。

### 12.1 拓扑与磁盘布局

灾备区（`--dr/--store <dir>`）是独立于工作库的目录（可放在另一块盘/另一个目录模拟灾备站点），
工作库根目录下的 `dr-link.json` 只记录“我关联了哪个灾备区”：

```
<work-root>/
  library.json / blobs/ / ...        # 工作库（可被保存/淘汰/GC；丢失即灾难场景）
  dr-link.json                       # 灾备关联：store 绝对路径、baselineId、baselineSeq
<dr-store>/
  dr.json                            # 灾备区描述符（storeId、基线序号、来源路径审计）
  baseline/
    baseline.json                    # 只读基线清单：完整元数据快照(versions/evictions/
                                     #   config/commits，租约清空) + 载荷索引 + baselineSeq
    blobs/ab/<sha256>                 # 基线时刻 blobs/ 的全量原样副本（文件 0444/目录 0555）
  batches/
    000002-<batchId>.batch           # 每批一个不可变容器（先 *.tmp 再原子 rename）
    000003-<batchId>.batch
    …
  state/
    receive-paused.json              # 接收暂停标记（dr pause 写入，dr resume 删除）
```

批次容器是零依赖的简单二进制格式：`magic "SNAPDRB1"(8) + headerLen(u32LE) +
清单 JSON + 各内嵌载荷原始字节 + 整包 sha256 尾(32)`。清单 `DrBatchManifest`
完整携带该次提交的 `VersionRecord`（路径/哈希/大小/ID/时间/说明）与同批
`EvictionRecord[]`（含精确 `evictedAt`），以及本包内嵌的载荷引用；
容器自带长度帧与校验尾，任何截断/位翻转都会被 `inspectBatchFile`/`dr verify`
判定为无效。

### 12.2 标准流程（与 `scripts/dr-demo.sh` 一致）

```bash
# 1) 工作库正常初始化并保存“含 4 MiB 共用素材”的基线版本 #1
node --import tsx src/cli.ts init -r ./work-lib --history-capacity 1GiB --ingest-peak 1GiB
node --import tsx src/cli.ts save -r ./work-lib ./assets-v1 -m '基线：4MiB 共用素材'

# 2) 建立只读基线（复制全部载荷 + 元数据快照 + 写关联 + chmod 只读）
node --import tsx src/cli.ts dr baseline -r ./work-lib --dr ./dr-store

# 3) 之后每次 save 提交成功后自动追加一个批次（无需额外命令）
node --import tsx src/cli.ts save -r ./work-lib ./edit-v2 -m '替换 64KiB #1'
node --import tsx src/cli.ts save -r ./work-lib ./edit-v3 -m '替换 64KiB #2'
node --import tsx src/cli.ts save -r ./work-lib ./edit-v4 -m '替换 64KiB #3'

# 4) 暂停接收（标记持久化；也可对具体接收端 --to <replica> 同时打标）
node --import tsx src/cli.ts dr pause  --dr ./dr-store

# 暂停期间工作库的保存（含历史容量淘汰）与 gc 照常完成，批次仍由保存钩子写入灾备区
node --import tsx src/cli.ts save -r ./work-lib ./more -m '暂停中的保存'
node --import tsx src/cli.ts gc   -r ./work-lib

# 5) 恢复接收并把漏收批次按序应用到接收端库（可重复执行，幂等）
node --import tsx src/cli.ts dr resume  --dr ./dr-store
node --import tsx src/cli.ts dr receive  --dr ./dr-store --to ./replica-lib

# 6) 工作库丢失：仅凭 dr-store（基线+已收批次）在新目录重建到最后完整批
rm -rf ./work-lib
node --import tsx src/cli.ts dr recover --dr ./dr-store --to ./recovered-lib
node --import tsx src/cli.ts list -r ./recovered-lib     # 版本列表与原库一致
node --import tsx src/cli.ts restore -r ./recovered-lib latest ./out
```

未使用自动钩子时（例如对旧库或只想显式分批），可用
`dr collect -r <工作库> --dr <灾备区>` 依据 `library.json` 中只追加的
提交日志 `meta.commits` 按序号补齐所有缺失批次；`dr collect --fault crash-mid-batch`
可注入“生产批次中途 SIGKILL”（留下 `.tmp-*` 半截包，正式批次不出现）。

### 12.3 为什么三批含清单 ≤ 256 KiB

批次只内嵌**基线与此前批次尚未覆盖的内容寻址载荷**：建立基线时 4 MiB 共用素材
（以及首个 64 KiB 文件、工程小文件）已随基线传送；三次保存各替换一个
64 KiB 文件，新内容是三个不同哈希，每批恰好内嵌 1 × 64 KiB。每批清单只含
路径/哈希/大小等元数据（本场景约 0.7 KB），加上 12 B 帧与 32 B 校验尾。

`scripts/verify-dr.ts` DR-1 与 `scripts/dr-demo.sh` 实测（确定性合成数据）：

```
三批含清单合计传送 = 198 957 B ≈ 194.3 KiB（上限 256 KiB）
  载荷净增量 3 × 64 KiB = 192.0 KiB
  清单/帧/校验尾合计约 2.3 KiB
单次 dr recover 整进程墙钟 ≈ 0.26 s；recover+list 两进程合计 ≈ 0.46 s（上限 3 s）
```

传送量口径就是 `dr/batches/*.batch` 正式容器文件的字节和
（`dr status --json` 的 `batchTransferBytes`、每次 `save --json` 的
`dr.packageBytes` 同口径）；`.tmp-*` 半截文件不计入。基线的 4 MiB 是一次性
起点材料，不属于“三批”。

### 12.4 暂停 / 补齐与“末批中断也能恢复”

- **暂停是接收端状态**：`dr pause` 在 `<dr-store>/state/receive-paused.json`
  （可选再在 `--to` 接收端目录写 `dr-receive-paused.json`）落标记；
  `dr receive`/`dr recover` 启动时先检查标记，命中即返回 `paused:true` 且不播种、
  不应用。生产侧的批次写入是 save 提交后的本地动作，与接收标记无关，
  所以暂停期间保存/淘汰/GC 全部能完成，批次在灾备区累积。
- **补齐按序连续应用**：接收端是一个标准快照库，其 `library.json.nextSeq`
  即下一个待应用序号。每批先把内嵌载荷以临时文件 + 原子 rename 落入
  `replica/blobs`（逐载荷 sha256 校验，已存在完好载荷跳过），再在元数据锁内
  核对序号与清单引用、**同时复现该批的版本追加与淘汰移除**，最后原子发布
  `library.json`。元数据提交是批次生效的唯一标志；进程在载荷落盘后、元数据
  提交前崩溃，重放幂等。
- **末批中断**：枚举批次时对每个正式容器完整巡检（魔数/长度帧/整包 sha256 尾/
  逐载荷哈希）。应用循环从 `nextSeq` 起只走“完整有效且序号连续”的批；
  遇到被截断/损坏的正式包、同序号 `.tmp-*` 半成品或缺批，立即停在上一完整批，
  报告 `incomplete:{seq,reason,file}` 与 `invalidBatches`，恢复库
  `recoveredSeq` 即最后一批完整提交。截断的末批被 `dr verify` 以退出码 3 报出；
  删掉坏包后 `dr collect` 重产该批（或重新拷贝完整包），再次 `dr recover`
  即得到全量。DR-3/DR-3b 分别覆盖“截断正式包”“半成品临时包”“collect 中途
  SIGKILL”三种中断。

### 12.5 一致性保证

恢复出的库不是“文件堆叠”，而是通过同一套 `library.json` 模型重放提交：

- **版本列表一致**：每个 `VersionRecord`（含 `seq/id/message/createdAt/files`）
  原样来自批次清单，恢复后 `list --json` 的版本数组与工作库删库前快照逐字段相等
  （DR-1/DR-2 均做深比较断言）；
- **淘汰结果一致**：批次携带同批 `EvictionRecord[]`，接收端把淘汰记录并入
  审计并从可见 `versions` 移除对应序号——与源库“新版本与淘汰同一次原子发布”
  的效果完全相同；因此恢复库对已淘汰版本新发起 `restore <seq>` 同样返回码 4；
- **文件字节一致**：所有可见版本引用的哈希由“基线载荷 ∪ 各批内嵌载荷”覆盖，
  应用前用 `verifyBlob` 逐条核对；恢复后 `check` 全通过，`restore` 产物与
  原始源树 `diff -r`/逐字节比对一致（含 4 MiB 共用文件）；
- 灾备材料侧的载荷并集甚至保留了源库已被 GC 回收的淘汰版本独有载荷
  （基线/批次是独立副本，源库 GC 不影响灾备区）。

### 12.6 `dr` 命令手册

所有子命令接受 `-r,--root <工作库>`（仅 baseline/collect 需要）、
`--dr/--store <灾备区>`、`--json`；位置简式 `dr baseline <工作库> <灾备区>`、
`dr recover <灾备区> <新库目录>`、`dr receive <灾备区> [接收端]` 也支持。
通用别名：`dr sync/apply/pull` = receive，`dr rebuild/restore-dr` = recover，
`dr export/pack` = collect，`dr info/state` = status，`dr check` = verify。

| 子命令 | 作用与关键 JSON 字段 / 退出码 |
| --- | --- |
| `dr baseline` | 建只读基线 + 写关联；返回 `baselineSeq/blobCount/blobBytes/readOnly`。重复建基线码 4 `DR_BASELINE_EXISTS`；空库码 5 `DR_NOT_READY` |
| `dr collect` | 按 `meta.commits` 补齐缺失批次；返回 `emitted[{seq,packageBytes,payloadBytes,embeddedBlobs}]`、`totalBatchBytes`；`--fault crash-mid-batch` 故障注入 |
| `dr pause` / `dr resume` | 写/删接收暂停标记（可配 `--to <replica>`）；JSON `paused`、`markers/removed` |
| `dr receive` | 应用/追赶批次到 `--to`（默认 `<dr>/replica`）；返回 `appliedSeqs/recoveredSeq/pendingSeqs/incomplete/invalidBatches/elapsedMs/versions/evictions`；`--follow [--interval-ms]` 常驻循环；`--hold-barrier <file>` 确定性暂停点 |
| `dr recover` | 灾难恢复到新目录（目标已存在默认码 4 `TARGET_EXISTS`，`--force` 幂等续收）；输出含 `versions` 列表与 `elapsedMs`，人类输出即正确版本列表 |
| `dr status` | 基线摘要、每批 `seq/name/packageBytes/manifestBytes/valid/invalidReason`、`batchTransferBytes/batchPayloadBytes`、`latestCompleteSeq/gapSeq`、暂停态与可选接收端进度 |
| `dr verify` | 重算基线载荷与每批容器/载荷哈希并检查连续性；有问题退出码 3 |
| `dr help` | 子命令帮助 |

新增错误码退出映射：`DR_BASELINE_EXISTS`→4；`DR_NOT_READY`→5；
`DR_BATCH_INVALID`→3；`DR_IO`→1。`dr recover`/`dr receive` 遇到末尾不完整批
**不**以失败退出：它们成功重建到最后完整批并在报告中给出 `incomplete`；
只有基线缺失、清单引用载荷缺失等硬错误才非零退出。

### 12.7 灾备验证覆盖（`scripts/verify-dr.ts`，132 项）

| 场景 | 关键断言 |
| --- | --- |
| DR-1 性能与丢库恢复 | 基线 3 载荷/4.06 MiB、权限位 0444；三批各仅 1×64KiB 增量；传送 198 954 B ≤ 256 KiB；recover 墙钟与 recover+list 合计均 < 3 s；删库后恢复列表/ID/时间/淘汰深相等；`check` 通过；#1/#3/#4 字节比对（含 4 MiB） |
| DR-2 暂停/淘汰/GC/补齐 | 容量 220 B 下暂停中保存 #2 淘汰 #1、GC 100 B、保存 #3 淘汰 #2、GC 120 B；暂停 receive 不播种；resume 后应用 [2,3]；接收端列表与淘汰审计（含 evictedAt）与源库逐字段一致；丢库再恢复一致；恢复库同样拒绝已淘汰 #1（码 4） |
| DR-3 末批中断 | 截断正式批 #5 → 恢复到 #4 且报告 incomplete；`dr verify` 码 3；重产 #5 后全量；`collect --fault crash-mid-batch` 被 SIGKILL、留 `.tmp`、恢复仅到基线 #1、重 collect 后到 #3 且字节一致 |
| DR-4 表面与边界 | help 关键字、重复基线码 4、缺参码 4、未知灾备区码 5、未知子命令码 4、目标已存在码 4/`--force` 幂等、`sync`/`rebuild` 别名、status/人类输出 |

运行：`npm run verify:dr`（类型检查 + 132 项，本机约 19 秒）；
讲解演示：`npm run demo:dr`。
