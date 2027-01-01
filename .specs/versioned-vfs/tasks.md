# Implementation Tasks — 版本化虚拟工作区与分级存储

[需求](requirement.md) · [设计](design.md) · [验收计划](test.md)

## 1. Overview
+
+**状态：已关闭。** 按用户决定结束本轮验收，不再补跑测试。T006-R 按豁免关闭，不代表同一发行包在全部平台通过。

**Priority:** 先消除大写入只能驻留内存的问题并证明原生工具仍然可用，再控制大目录和重复内容成本，最后改变持久对象表示。先改持久格式不能解决安装依赖的内存压力，还会提前引入升级风险。

前置规格的通过记录不算本次证据。每个增量默认生效，不设产品阶段开关或两套业务入口。每次改变协议、格式或可见行为时同步更新直接调用方、探测、升级、用户说明和实际用例。每道审查只检查所属增量，不改变运行时的团队角色或权限。

**共用验证约定：** 每个改动运行 `bun run check` 及受影响调用方测试；原生改动先运行 `bun run build:workspace` 并确认当前候选的 `--probe`。按 [test.md](test.md) 使用临时仓库、真实挂载和准确的安装包。每轮每平台每用例执行一次，团队任务走默认 VFS；不切换宿主隔离配置、不运行无关宿主对照，也不提供恢复对比的开关。未实现的用例不能记通过。耗时以首次有证据的执行记录为准。

T002、T001-R 的勾选保留原验收进度，不表示修订后的入口已验证。T003 回归和 T006 最终验收按新命令重新取证，历史结果不作为新门槛或替代证据。

## 2. Task List

### Phase 1: 有限内存下的正常文件读写 [code]
- [x] T001: [REQ-001] [REQ-002] [REQ-003] [NFR-001] [NFR-003] 将实时私有写入接入匿名临时池
- [x] T002: [REQ-006] [NFR-003] 从已安装 OMP 核对真实工具和分支路由

### Phase 1-R: Review Gate [orchestrator]
- [x] T001-R: Run spec-review + spec-test for Phase 1（Linux x64；Windows T-A08 未通过）

### Phase 2: 控制多分支和大量小文件的成本 [code]
- [x] T003: [REQ-001] [REQ-002] [REQ-006] [NFR-001] [NFR-002] 统一缓存预算，复用未变目录并验证失效
- [x] T004: [REQ-003] [REQ-004] [NFR-001] 跨分支复用稳定临时内容并在修改时分离（Linux、Windows x64）

### Phase 2-R: Review Gate [orchestrator]
- [x] T003-R: Run spec-review + spec-test for Phase 2（Linux x64；Windows T-A08 未通过）

### Phase 3: 可恢复的大文件局部版本 [code]
- [x] T005: [REQ-001] [REQ-002] [REQ-005] [NFR-001] [NFR-003] 接通持久增量读写、保护、升级与回收

### Phase 3-R: Review Gate [orchestrator]
- [x] T005-R: Run spec-review + spec-test for Phase 3（Windows x64 NTFS、WSL2 Linux x64 ext4；支持克隆的卷未覆盖）

### Phase 4: 真实并发负载和交付链路 [code]
- [x] T006: [REQ-001] [REQ-002] [REQ-003] [REQ-004] [REQ-005] [REQ-006] [NFR-001] [NFR-002] [NFR-003] 对同一候选执行放大场景与中断恢复，产出分平台证据

### Phase 4-R: Review Gate [orchestrator]
- [x] T006-R: Run spec-review + spec-test for Phase 4（按用户决定关闭，未达成全平台同包 PASS）

## 3. Task Details

### T001: [REQ-001] [REQ-002] [REQ-003] [NFR-001] [NFR-003] 将实时私有写入接入匿名临时池
- kind: backend
- Requirement ID: [REQ-001] [REQ-002] [REQ-003] [NFR-001] [NFR-003] [CON-001] [CON-002] [CON-003] [ASM-001]
- Design reference: design.md §2、§4.1–4.4、§4.7、§5
- Dependencies: None
- Target files: `native/workspace/{core.cpp,core.hpp,core-storage.hpp,core-storage-posix.hpp,core-temporary.hpp,core-ignore.hpp,winfsp.cpp,fuse.cpp,main.cpp}`、`bin/workspace-component.mjs`、`src/workspace/{workspace.ts,provider.ts,checkpoints.ts,branch-engine.ts}`、`tests/{workspace-core.cpp,workspace-component.test.ts,git-ignore-storage.test.ts,git-ignore-workflow.test.ts,versioned-vfs.live.ts}`、`tests/fixtures/vfs-storage.ts`、`README.md`。`core-temporary.hpp` 与 `vfs-*` 夹具为拟新增文件。
- Done criteria:
  - [x] 现有 `View` 的读写、截断、移动、切换、刷新与关闭都使用同一组区间引用。为私有驻留块和在途写入先预留空间，压力下换出；禁止按文件大小暂存。短写、取消、旧代次和容量错误不破坏已确认内容。
  - [x] 规则判定先于任何持久登记；冷恢复不需要临时池，跨主线切换保留实时内容，旧读者被正确固定。保护来源与实际移动确认仍分开。
  - [x] 升级内部统计与错误协议及包探测。交付共用取证 CLI 的单案例、外部证据目录和非零失败契约。T-A01–T-A06 在真实挂载验证，记录平台特有的映射、关闭与释放证据。
- 验收范围：协议 15，Windows x64 WinFsp 与 WSL2 Linux x64 FUSE3 的 T-A01–06 均通过。Windows 磁盘满使用仅替换临时卷位置的诊断构建，另验生产组件换出读回；Linux 生产组件在独立 4 MiB 限额卷实测。未验证 macOS。

### T002: [REQ-006] [NFR-003] 从已安装 OMP 核对真实工具和分支路由
- kind: test
- Requirement ID: [REQ-006] [NFR-003] [CON-001] [CON-002]
- Design reference: design.md §2、§4.7、§7
- Dependencies: T001（使用已接入换出的真实组件和共用证据入口）
- Target files: `tests/versioned-vfs.live.ts`、`tests/fixtures/{vfs-evidence.ts,vfs-omp.ts,vfs-omp-observe.ts,vfs-tools.ts,vfs-tools-sources.ts,vfs-tools-install.ts,vfs-tools-language.ts}`、`tests/team-acceptance-install.ts`、`src/host/route.ts`、`src/host/dispatch.ts`、`src/tools/{expert.ts,project.ts}`（后四项为验证对象，不预设需要修改）。
- Done criteria:
  - [x] 复用安装包身份校验和固定输入驱动。真实启动 Main、协调者、同组与异组专家；保留工具结果、实际 `cwd`、挂载身份、执行进程或 Worker、语言服务输出及真实交付回执。
  - [x] T-A07–T-A09 覆盖文件工具、AST、搜索、脚本、安装、编译、测试、语言服务及后台写者。T-A09 直接比对原生任务、分组、挂载视图和相对路径标记，核对写者排空前后、合入与显式交付的结果。不能用直接调用文件 API 的成功代替 OMP 工具执行；不改用户配置。

### T001-R: Review Gate for Phase 1
- kind: test
- Requirement ID: [REQ-001] [REQ-002] [REQ-003] [REQ-006] [NFR-001] [NFR-003]
- Design reference: design.md §4.1–4.4、§4.7、§5.2
- Dependencies: T001, T002
- Target files: T001、T002 的全部目标和 `test.md` T-A01–T-A09（只审查和执行）。
- Done criteria:
  - [x] 对 T001、T002 分别取得 `spec-review` 和 `spec-test` 的 PASS；审查临时文件保护、锁顺序、写者、预算与忽略投影。缺少实际平台证据不能记该平台通过。
- 历史验收记录（修订前）：T001、T002 独立复审通过。WSL2 Linux x64 候选 `b5040cbe196f6c2a` 的 T-A01–09 通过；T-A07–09 两种隔离设置均实际运行。T-A08 在私有测试目录使用 `umask 0022`，`0077` 下 pnpm 产生的 `0600` 模式仍不支持。
- 历史验收记录（修订前）：Windows x64 候选 `6cf15c311f4e24c1` 的 T-A01–07、T-A09 通过。T-A08 两种配置均失败：pnpm 10.28.2 在 WinFsp 解析项目 `realpath` 失败；npm 11.19.1、Bun 1.5.0、首次合入查询及卸载通过。未据此认定 Windows 整体通过。macOS 未验证。

### T003: [REQ-001] [REQ-002] [REQ-006] [NFR-001] [NFR-002] 统一缓存预算，复用未变目录并验证失效
- kind: backend
- Requirement ID: [REQ-001] [REQ-002] [REQ-006] [NFR-001] [NFR-002] [CON-001] [CON-003] [ASM-002]
- Design reference: design.md §4.1–4.4、§4.7、§7
- Dependencies: T001-R（已接入的换出、计量与工具取证入口）
- Target files: `native/workspace/{core.cpp,core.hpp,core-storage.hpp,core-temporary.hpp,core-ignore.hpp,git-batch-reader.hpp,winfsp.cpp,fuse.cpp,main.cpp}`、`src/workspace/workspace.ts`、`bin/workspace-component.mjs`、`tests/{workspace-core.cpp,workspace-component.test.ts,versioned-vfs.live.ts}`、`tests/fixtures/{vfs-storage.ts,vfs-evidence.ts,vfs-omp.ts,vfs-tools.ts,vfs-scale.ts}`、`README.md`。
- Done criteria:
  - [x] 四类受控分配共用总预算；记录同时占用峰值、在途预留、不可驱逐项和池空间。在全固定、取消及释放交错下不会持锁互等。给出配额的原始测量与取舍，不把建议值写成 RSS 保证。
  - [x] 目录筛选摘要按规则、身份、保护和变更范围失效；无关合入保留临时子树引用。移动、重建、规则变化、真实编辑及换出在工具中有正确的可见性和失效效果。
  - [x] 验证 T-A10–T-A12，并复跑 T-A02、T-A03、T-A07–T-A09。安装用例从参数解析、任务启动到证据汇总只保留默认团队 VFS 路线，按 T-A09 直接核对实际路由。附访问节点数、分配量、进程启动次数和热集对照，不能仅凭耗时推断实现。
- ABI 16 分项取证（不是最终同包矩阵）：Windows、WSL2 Linux x64 的 T-A02、03、10–12 通过。四组累计写入 85,983,232 字节；保留 8 MiB 私有驻留阈值以尽早换出，在共享 80 MiB 上限内为并发 I/O 和完成操作留空间。同步受控峰值分别为 9,656,828、9,641,436 字节，不是 RSS。另测 3 个排队、取消 2 个、释放后剩余请求完成。128/512 叶节点下 25 对无关操作访问和分配计数相同；Windows 部分保护合入均为 74 次差异访问、1 个 688 字节节点。冷热扫描各命中 196 文件的 328 行，各平台正常场景各启动 1 个 Git 批读进程，无重启。
- 单次默认团队路径 T-A07–09：Windows `acaa3376632c8329` 的 T-A08 仍有 pnpm `realpath` 失败，另两项通过。Linux 曾在编译时发生 FUSE 进程异常退出；修正目录锁晚于应答释放的问题后，`0577b8c906766d9d` 三项通过，不能据此确定此前异常的唯一原因。macOS 未验证。

### T004: [REQ-003] [REQ-004] [NFR-001] 跨分支复用稳定临时内容并在修改时分离
- kind: backend
- Requirement ID: [REQ-003] [REQ-004] [NFR-001] [CON-002] [ASM-001]
- Design reference: design.md §4.3–4.5、§5.1
- Dependencies: T003（临时引用、预算和分项计数已统一）
- Target files: `native/workspace/{core.cpp,core.hpp,core-temporary.hpp,main.cpp}`、`src/workspace/workspace.ts`、`bin/workspace-component.mjs`、`tests/{workspace-core.cpp,workspace-component.test.ts,versioned-vfs.live.ts}`、`tests/fixtures/{vfs-storage.ts,vfs-scale.ts}`、`README.md`。
- Done criteria:
  - [x] 只在同一团队同一实例内核验、合并稳定的只读内容引用，竞争失败不改变新版本。共享不影响目录、身份和模式，去重索引不能持有最后一份正文。
  - [x] T-A13 验证共享前后、并发命中、同名异内容、覆盖、旧句柄和最后释放；复跑 T-A02、T-A04–T-A06、T-A10。分别报告实际正文、索引、在途峰值和释放后的空间。

### T003-R: Review Gate for Phase 2
- kind: test
- Requirement ID: [REQ-001] [REQ-002] [REQ-003] [REQ-004] [REQ-006] [NFR-001] [NFR-002]
- Design reference: design.md §4.2–4.5、§4.7
- Dependencies: T003, T004
- Target files: T003、T004 的全部目标和 `test.md` T-A10–T-A13 及上述回归（只审查和执行）。
- Done criteria:
  - [x] 对 T003、T004 分别取得 `spec-review` 和 `spec-test` 的 PASS；核对资源计量无重复或漏项、内容共享不越界、失效不丢编辑、错误可重试。
- T003、T004 分项独立复审及 WSL2 Linux x64 实测通过。ABI 17 `db74b475a8bcf851` 的 T-A02、04–06、08、10、13 均通过。T-A13 六个文件共 20 MiB，稳定后四份正文 10.5 MiB，正文并发峰值 20,447,284 字节，弱索引 416 字节。双方合计比较 19 MiB；旧读者退出后复用 4.5 MiB，池文件未增长，最终正文、索引及预留归零。
- Windows `be5030477bd32103` 的 T-A02、04–06、10 通过。T-A13 共享后正文 10.5 MiB，覆盖 4 KiB 实增 4 KiB，最终正文归零、索引回到基线；挂载 `chmod(0755)` 返回 `ENOTSUP`，权限项未通过。未将 POSIX 可执行位变更视作 Windows 已支持。
- Windows 后续原生组件 `f7af7f3f885d1bcf` 通过 T-A13、02、04。改用 NTFS 实际可变的只读属性：物理与挂载文件均为 `0666 → 0444 → 0666`，新写打开依次成功、返回 `EPERM`、成功；同内容的另一组和独立团队始终可写，Git 模式未变。Linux 仍验证 `0644 → 0755`。

### T005: [REQ-001] [REQ-002] [REQ-005] [NFR-001] [NFR-003] 接通持久增量读写、保护、升级与回收
- kind: backend
- Requirement ID: [REQ-001] [REQ-002] [REQ-005] [NFR-001] [NFR-003] [CON-001] [CON-002] [CON-003]
- Design reference: design.md §4.1、§4.6–4.7、§5、§7
- Dependencies: T003-R（冻结区间、有限缓冲和临时共享已可用）
- Target files: `native/workspace/{core.cpp,core.hpp,core-storage.hpp,core-catalog.hpp,core-clone.hpp,main.cpp}`、`bin/workspace-component.mjs`、`src/storage/{content-objects.ts,content-object-files.ts,object-bootstrap.ts,workspace-object-maintenance.ts,workspace-collection.ts,git-blob-sources.ts,git-protection.ts,workspace-store.ts,control-db.ts,workspace-upgrade.ts,version-store.ts}`、`src/workspace/{workspace.ts,checkpoints.ts,branch-engine.ts,mount-mapping.ts}`、`src/publication/{team-delivery-plan.ts,team-delivery-images.ts,team-delivery.ts}`、`tests/{versioned-vfs.live.ts,content-interoperability.test.ts,native-clone.test.ts,workspace-component.test.ts,p2-collection.test.ts,git-retention.test.ts}`、`tests/fixtures/vfs-delta.ts`、`README.md`。
- Done criteria:
  - [x] 增量格式、读写双方、格式探测、保护依赖、授权回收和中断重开在同一增量交付。基础、替换范围、片段及完整摘要可核验；任何持久引用都不依赖临时池。旧团队按原输入可读，旧组件不会误解新格式。
  - [x] 局部修改新增空间按实际片段与描述计；同一文件多版不形成递归链。能通过原生随机读取、TS 全量读取、冲突比较和实际交付核对相同结果。实际复制仍验证原生克隆和不支持时的回退。
  - [x] T-A14–T-A17 覆盖重开、升级、故障、共享回收和交付；复跑 T-A01–T-A03、T-A05、T-A10，以及现有内容互操作与交付回归。
- 首轮 ABI 18：Windows 组件 `8353dd49d9f2a3cd`、Linux 归档 `22d9ab2edeec693f` 均通过 T-A01–03、05、10、15、17。T-A15 核对了两队共用基础、重打包、三处写入中断、清理重放及最后释放；T-A17 核对冲突、忽略规则变更、首项落盘后中断及原键续交。Windows T-A15 修正测试团队名后复测，二进制未变。
- Windows 首轮 T-A14：100 个空分支共用 1 个版本根、11 页，未新增完整对象或增量；NTFS 两次原生克隆均明确返回不支持。随后 1 GiB Git 顺序读取超过两遍正文上限，首轮后续保存与交付未执行。Windows T-A16 在升级前因探针日志路径过长失败。以上分项证据不代表同一候选已完成验收。

### T005-R: Review Gate for Phase 3
- kind: test
- Requirement ID: [REQ-001] [REQ-002] [REQ-005] [NFR-001] [NFR-003]
- Design reference: design.md §4.6、§5、§7
- Dependencies: T005
- Target files: T005 的全部目标和 `test.md` T-A14–T-A17 及上述回归（只审查和执行）。
- Done criteria:
  - [x] T005 的 `spec-review` 和 `spec-test` 均为 PASS；确认跨团队最后依赖、损坏拒绝、格式升级和旧目录读者的证据，不接受仅用文件大小证明克隆或增量。
- Windows x64 NTFS 限定验收：独立源代码及用例复审通过。组件 `ddd8dd1df1d96e72`、安装包 `b74cbd53c2359e5e` 通过 T-A01–03、05、10、14–17；配额故障使用独立诊断构建。安装包从真实 ABI 17 续派，五种损坏副本拒绝，106 字符临时目录下探针成功并清空。读校验期间取消后可继续恢复，已完成的释放不重复执行。
- T-A14 的两个 1 GiB 文件在四轮局部保存中合计实增 64、128、128、64 KiB，8 个增量均为一层，无新增整份散对象。12 次 TS 冷读、62 个历史随机范围和 6 轮合并交付通过。首读 Git 流量 2 GiB，窗口文件峰值 67,174,400 字节。100 个空分支仍共用一个根。NTFS 克隆调用返回 50，ext4 返回 95，两者只证明真实回退；未取得支持克隆的卷，未验证克隆成功和部分克隆取消。
- WSL2 Linux x64 ext4 安装包 `75809a7c43ef32c3` 的 T-A14、16 通过。100 个空分支不新增对象，双来源四轮局部保存共 8 个一层增量，合计逻辑增长 272,048 字节、实际分配增长 286,720 字节；密集改写转为完整对象。12 份完整摘要、124 次原生范围读取及六轮冷读、合并、交付、历史重开均通过。ABI 17 直接升级、中断后续迁和五类损坏拒绝通过。其余回归见上轮，终验另用同一候选。

### T006: [REQ-006] 对同一候选执行放大场景与中断恢复，产出分平台证据
- kind: test
- Requirement ID: [REQ-001] [REQ-002] [REQ-003] [REQ-004] [REQ-005] [REQ-006] [NFR-001] [NFR-002] [NFR-003] [ASM-001] [ASM-002]
- Design reference: design.md §4.4–4.7、§5.2、§7
- Dependencies: T005-R（同时具备新版内容目录和全部工具链）
- Target files: `tests/versioned-vfs.live.ts`、`tests/fixtures/{vfs-scale.ts,vfs-tools.ts,vfs-storage.ts,vfs-delta.ts}`、`tests/{team-acceptance-install.ts,team-acceptance-run.ts,p2-publication.test.ts}`、`README.md`。
- Done criteria:
  - [x] 实现 T-A18–T-A20 的并发负载、资源计量和中断恢复驱动。使用同一候选按平台各执行一次 T-A01–T-A20，分列原生挂载、已安装 OMP 和旧包升级的结果。T-A19 的十组并发和 T-A20 的多轮恢复均在各自用例内执行。
  - [x] 证据含候选身份、实际工具轨迹、各存储峰值、输入输出校验、未执行单元和失败原因。资源不足时只允许标为阻塞，不得把缩小版或无动作的退出 0 记为完整验收。
- T-A18 按修订后的目标执行：256 MiB、4,096 个小文件全部读回、删除并重建；测试预检仅需 1 GiB 可用（含 512 MiB 余量），不改变产品启动要求。未执行旧的 10 GiB 和 10 万文件规模。超时保护不作为性能达标依据。
- Windows x64 NTFS，候选 `244dd0d85811c777`、组件 `2dc4f315c55ea50c`：原生挂载 14 项通过，安装包 T-A07、09、19、20 和 ABI 17→18 升级 T-A16 通过。T-A08 的 pnpm 10.28.2 在 WinFsp 的 `realpath` 失败（系统返回 1005），npm 和 Bun 的成功不抵消该失败。合计 19/20。T-A18 两轮全部读回；受控峰值 8,694,613 / 83,886,080 字节，进程驻留峰值 30,023,680 字节，临时池分配峰值 260,964,352 字节，最后释放后为零。两轮逐项删除分别用时 86.16、97.47 秒。
- WSL2 Ubuntu x64 ext4，候选 `87cdfc9cfdb93487`、组件 `bf782d67126fc804`：原生挂载 14 项、安装包 T-A07–09、19、20 和 ABI 17→18 升级 T-A16 全部通过，合计 20/20。T-A18 受控峰值 8,693,059 / 83,886,080 字节，进程驻留峰值 39,346,176 字节，匿名池分配峰值 260,308,992 字节，最终归零。两轮逐项删除分别用时 93.22、247.88 秒，占整例耗时约 86%。索引 `linux-p5b-index.json` SHA-256 `d162f4d2dce24a3fa3d579bdae57131dabfcd9af86b60c4c402958f53da3a041`。
- 两端 T-A19、20 独立复核通过。十组、20 名专家在安装脚本共同运行期间完成工具操作，Windows 和 WSL2 Linux 的重叠期分别为 10.716 秒和 4.187 秒；均实测逻辑 5,251,410 字节、唯一 263,501 字节，释放后私有载荷和去重项均归零。五轮安装包挂载、四处中断恢复、旧租约与迟到回调拒绝、忙写者释放后重试通过。未以强制卸载代替自然退出。

### T006-R: Review Gate for Phase 4
- kind: test
- Requirement ID: [REQ-001] [REQ-002] [REQ-003] [REQ-004] [REQ-005] [REQ-006] [NFR-001] [NFR-002] [NFR-003]
- Design reference: design.md §5–7
- Dependencies: T006
- Target files: T006 的全部目标、候选证据及 `test.md` 的全部平台与用例（只审查和执行）。
- Done criteria:
  - [x] 已核对分平台证据并完成静态复查。原定 `spec-review` 和 `spec-test` 均为 PASS 的门槛按用户决定豁免，未将静态复查意见记为已修复。关闭本身不执行提交、推送或发布。
- Linux 旧候选在内核挂载消失后等待接收线程退出，30 秒关闭超时。复制挂载命名空间的单文件回归复现了同类故障，未确认原现场的持有者。修复后该回归和原有三项挂载测试通过；四处线程创建失败和两处接收失败注入均无挂载残留。新候选 T-A18 自身记录关闭 9.30 毫秒、同一进程已停、内核挂载为空、目录移除。外部 `/proc` 观察器因旧路径限制未运行，未计作独立取证。
- Windows 原候选保留 19/20 的结果。改用 WinFsp Mount Manager 目录挂载后，另一安装包单独通过 T-A08（含 pnpm），不合并为同包 20/20。WSL2 Linux x64 原候选为 20/20。两端物理卷仅验证克隆回退；macOS 未执行。

## 4. Dependency Graph

`T001 → T002 → T001-R → T003 → T004 → T003-R → T005 → T005-R → T006 → T006-R`。每个审查门槛同时直接依赖本阶段全部实施任务；上图省略传递边。

## 5. Parallel Execution Plan

共用 `core.cpp`、组件协议或验收入口的任务顺序集成，避免一方写入新格式时读者尚未支持。冻结对应候选后，不同平台可在独立的临时仓库、配置和证据目录运行；同一台机器上的峰值测量单独执行，避免相互影响。修复后重跑受影响场景，保留此前失败记录。最终各平台、各用例的证据绑定同一候选，不能拼接不同版本的通过记录。
