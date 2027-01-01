# Implementation Tasks — Git 基线与虚拟工作区存储减量

## 1. Overview

**Priority:** 先固定基线身份和恢复责任，再让所有读者复用 Git、减少目录重复，最后切换真实派工与交付入口。原生克隆是独立的存储优化；必须通过实际保存路径验证。阶段是实施分工，不是运行时的审批流程。

**验收范围：** Windows x64 WinFsp 和 WSL2 Linux x64 FUSE3 实测 T-A01–06、T-A09–12。T-A06 的 80 和 800 文件样本均只保存一份提交清单；增加根规则分别新增 4 和 5 个 Merkle 页，无修改分叉不新增路径行或页。T-A07–08 在隔离 Linux 虚拟机中通过实际检查点保存验证：XFS 的 `FICLONE` 成功克隆 524,305 字节，内核返回 0；tmpfs 和 Windows NTFS 分别验证不支持时的回退。两种 `OMP_CONDUCTOR_TEST_MODE` 取值下交付用例均通过，直接挂载用例不证明 OMP 调度后端不同。旧团队使用前代格式夹具；未验证 macOS、Windows 克隆命中或完整旧安装包升级矩阵。

## 2. Task List

### Phase 1: 提交来源与有效视图 [code]
- [x] T001: [REQ-001] [REQ-002] 生成提交清单和根文件覆盖
- [x] T002: [REQ-003] [NFR-001] 固定来源并保护恢复与清理

### Phase 1-R: Review Gate [orchestrator]
- [x] T001-R: Run spec-review + spec-test for Phase 1

### Phase 2: 存储、挂载与复制 [code]
- [x] T003: [REQ-003] [NFR-001] 从 Git 提供已提交内容
- [x] T004: [REQ-003] 共享目录根并减少版本重复
- [x] T005: [REQ-004] 在大文件增量保存时启用原生克隆

### Phase 2-R: Review Gate [orchestrator]
- [x] T003-R: Run spec-review + spec-test for Phase 2

### Phase 3: 派工、交付和实测 [code]
- [x] T006: [REQ-005] 切换启动入口并保护用户工作树
- [x] T007: [NFR-001] 验证新旧工作区、实际存储增长和平台行为

### Phase 3-R: Review Gate [orchestrator]
- [x] T006-R: Run spec-review + spec-test for Phase 3

## 3. Task Details

### T001: [REQ-001] [REQ-002] 生成提交清单和根文件覆盖
- kind: backend
- Requirement ID: [REQ-001] [REQ-002] [ASM-001]
- Design reference: design.md §4.1、§5.1
- Dependencies: None
- Target files: `src/baseline/baseline.ts`, `src/baseline/baseline-git.ts`, `src/baseline/baseline-files.ts`, `src/baseline/baseline-capture.ts`, `src/baseline/baseline-worker.ts`, `tests/baseline.test.ts`, `tests/git-baseline.test.ts`
- Done criteria:
  - [x] 生产与同步采集共用固定提交、空树、项目范围、根 `.gitignore` 的候选构建规则。专用真实磁盘扫描功能仍可独立使用；候选在所有读者就绪前不替换已接受基线。
  - [x] 用 HEAD、索引、磁盘三份不同内容区分输入来源；覆盖规则缺失、空、仅本地、链接、变化、无首提、子目录和分支切换。更新断言，不删除对用户索引的保护。

### T002: [REQ-003] [NFR-001] 固定来源并保护恢复与清理
- kind: backend
- Requirement ID: [REQ-001] [REQ-003] [NFR-001] [CON-002]
- Design reference: design.md §4.2、§5、§7
- Dependencies: T001（候选身份与覆盖引用）
- Target files: `src/baseline/baseline-capture.ts`, `src/baseline/baseline-git.ts`, `src/storage/workspace-store.ts`, `src/storage/control-db.ts`, `src/storage/epoch-recovery.ts`, `src/storage/workspace-collection.ts`, `src/storage/workspace-management.ts`, `tests/workspace-cleanup.test.ts`, `tests/git-baseline.test.ts`
- Done criteria:
  - [x] 新格式能原子接受受保护的候选。取消、失租及引用创建前后中断均能追认或回收自己的记录；不删除被换值的引用，不产生用户提交。
  - [x] 不同项目范围和团队可独立保留同一提交；正常重打包、原分支改写及清理一队不影响另一队。旧格式不会按新 HEAD 重新解释。

### T001-R: Review Gate for Phase 1
- kind: test
- Requirement ID: [REQ-001] [REQ-002] [REQ-003] [NFR-001]
- Design reference: design.md §4.1、§5
- Dependencies: T001, T002
- Target files: T001、T002 所列实现及测试（仅审查）
- Done criteria:
  - [x] T001、T002 各自的 spec-review 和 spec-test 均为 PASS；确认未把 `.gitignore` 模式当成导入清单。

### T003: [REQ-003] [NFR-001] 从 Git 提供已提交内容
- kind: backend
- Requirement ID: [REQ-003] [NFR-001] [CON-001] [CON-002]
- Design reference: design.md §2、§4.2、§4.6
- Dependencies: T001-R（已固定的来源描述与恢复协议）
- Target files: `src/storage/content-objects.ts`, `src/storage/retained-source-catalog.ts`, `src/storage/retained-sources.ts`, `src/workspace/workspace.ts`, `bin/workspace-component.mjs`, `native/workspace/main.cpp`, `native/workspace/core-storage.hpp`, `native/workspace/core-catalog.hpp`, `native/workspace/core-storage-posix.hpp`, `tests/retained-sources.test.ts`, `tests/content-interoperability.test.ts`, `tests/git-baseline.test.ts`
- Done criteria:
  - [x] TS 与原生挂载均可读取 loose、packed 和大 blob；Git OID 与内容摘要各自验证，读取全部提交文件不产生永久内容镜像。
  - [x] 读取短缺、损坏、协议不兼容均明确失败，不回退到磁盘或网络；取消和卸载释放批读器和临时资源。原有 CAS 增量和旧来源仍可读。

### T004: [REQ-003] 共享目录根并减少版本重复
- kind: backend
- Requirement ID: [REQ-003] [NFR-001]
- Design reference: design.md §4.3、§5
- Dependencies: T001-R（共享清单身份与团队引用生命周期）
- Target files: `src/baseline/baseline-capture.ts`, `src/storage/workspace-store.ts`, `src/storage/version-store.ts`, `src/storage/version-codec.ts`, `src/storage/merkle-pages.ts`, `src/storage/workspace-collection.ts`, `src/collaboration/contribution-replay.ts`, `tests/version-store.test.ts`, `tests/version-merkle.test.ts`, `tests/git-baseline.test.ts`
- Done criteria:
  - [x] 并发建队、仅规则不同、无修改分叉和单路径保存不重复持久化完整清单；分支身份、重命名与删除语义继续独立。
  - [x] 重启后读取同一有效树；清理按共享根可达性保留数据。报告对象、路径索引和数据库使用页，分开说明历史占用。

### T005: [REQ-004] 在大文件增量保存时启用原生克隆
- kind: backend
- Requirement ID: [REQ-004] [CON-001] [CON-002] [ASM-002]
- Design reference: design.md §4.4
- Dependencies: T003（共用的原生源读取与校验边界）
- Target files: `native/workspace/core.cpp`, `native/workspace/core-storage.hpp`, `native/workspace/core-storage-posix.hpp`, `tests/workspace-core.cpp`, `tests/native-clone.test.ts`
- Done criteria:
  - [x] 已有普通文件源的第二次保存调用平台原生克隆；验证成功返回、部分块修改、截短再增长、非对齐尾部、同内容竞争及原版本可读。
  - [x] 真实不支持或跨卷走独立复制，拒绝访问、空间不足和取消不发布残缺目标；分别记录命中与回退，不改变虚拟分支创建方式。

### T003-R: Review Gate for Phase 2
- kind: test
- Requirement ID: [REQ-003] [REQ-004] [NFR-001]
- Design reference: design.md §4.2–4.4、§4.6
- Dependencies: T003, T004, T005
- Target files: T003、T004、T005 所列实现及测试（仅审查）
- Done criteria:
  - [x] T003、T004、T005 各自的 spec-review 和 spec-test 均为 PASS；平台缺口单列，不以回退或跳过冒充克隆成功。

### T006: [REQ-005] 切换启动入口并保护用户工作树
- kind: backend
- Requirement ID: [REQ-001] [REQ-002] [REQ-005] [CON-002]
- Design reference: design.md §4.1、§4.5、§7
- Dependencies: T003-R（新基线已可保存、挂载和恢复）
- Target files: `src/host/extension.ts`, `src/host/dispatch.ts`, `src/baseline/baseline.ts`, `src/baseline/baseline-worker.ts`, `src/publication/team-delivery-plan.ts`, `src/publication/team-delivery.ts`, `src/publication/real-files.ts`, `tests/p1-host.test.ts`, `tests/p2-publication.test.ts`, `tests/fixtures/team-delivery.ts`, `README.md`
- Done criteria:
  - [x] 新团队真实入口采用新语义，续派不重采。以覆盖后的起点判定净变化；交付保留磁盘独立编辑、索引、换行与上次接纳结果，冲突有回执。
  - [x] 修订依赖旧起点的夹具：需要在基线中可见的输入明确提交，专测用户未提交修改的用例保留。文档说明未跟踪依赖不再随团队出现及私有引用生命周期。

### T007: [NFR-001] 验证新旧工作区、实际存储增长和平台行为
- kind: test
- Requirement ID: [REQ-001] [REQ-002] [REQ-003] [REQ-004] [REQ-005] [NFR-001]
- Design reference: design.md §5–7
- Dependencies: T006（真实启动和交付链路）
- Target files: `tests/git-baseline.test.ts`, `tests/native-clone.test.ts`, `tests/p2-publication.test.ts`, `tests/p1-host.test.ts`, `tests/workspace-win.test.ts`, `tests/p3-unix.test.ts`, `tests/fixtures/legacy-baseline.ts`
- Done criteria:
  - [x] 补齐 `test.md` 的同名测试过滤项。夹具使用一次性仓库和真实提供程序，保留测量前后数据及系统调用结果；不能只测同步采集或独立的克隆辅助函数。
  - [x] 对比旧工作区恢复、跨组可见性、真实占用卸载、清理和重启。按宿主与执行模式分别输出结果、失败及跳过原因。

### T006-R: Review Gate for Phase 3
- kind: test
- Requirement ID: [REQ-001] [REQ-002] [REQ-003] [REQ-004] [REQ-005] [NFR-001]
- Design reference: design.md §7
- Dependencies: T006, T007
- Target files: T006、T007 所列实现、文档及测试（仅审查）
- Done criteria:
  - [x] T006、T007 各自的 spec-review 和 spec-test 均为 PASS，核对 `test.md` 的实测证据及平台缺口；缺失必要证据时不宣布验收完成。

## 4. Dependency Graph

`T001 → T002 → T001-R → {T003 → T005, T004} → T003-R → T006 → T007 → T006-R`。各阶段审查覆盖本阶段全部任务，不仅是最后一项。

## 5. Parallel Execution Plan

T003、T004 在共享输入确定后可分别开发读取和目录存储；两者都修改 `tests/git-baseline.test.ts`，共用夹具和该文件的合入由一人负责，无法分离时串行。T005 等 T003 确定源文件生命期后再修改同一原生存储模块。其他工作按依赖顺序进行。
