# OMP Conductor

在终端里把一个开发目标交给 OMP 团队。主会话用 OMP 原生 `task` 启动一名协调者，协调者用原生 `task` 分派专家，按需要安排检查。专家在各组的挂载工作区协作。你可以在主会话里查看进度、调整方向和暂停任务。

**文件交件合并成功即落盘，但不会提交 Git。** 只调查可以只交报告，未交件的草稿不会写入真实工作树。Git 交付由协调者在真实项目中另行执行：没有明确禁止时，按最终工作树内容做一次本地提交并核实；不推送。你可以明确要求留在工作树，不提交 Git。

## 安装

[从 npm 安装](https://www.npmjs.com/package/@chaorenex1/omp-conductor)时，Windows x64 和 Linux x64 使用随包分发的工作区程序，不用自行编译，也不用单独全局安装 `omp`。系统仍需提供对应的文件系统驱动。本文描述仓库当前的用法；旧版安装包的交件和提交行为可能不同。

两个平台都需要 [Node.js](https://nodejs.org/zh-cn/download)（推荐 22 或 24 LTS，含 npm）、[Bun](https://bun.sh/docs/installation) ≥ 1.4.4 和 Git。以下示例假定已安装 x64 版 Node.js；如果已有符合要求的 Bun，可以跳过安装 Bun 的命令。

### Windows x64（PowerShell）

1. 安装 [Git for Windows](https://git-scm.com/download/win) 和 [WinFsp 2.x](https://winfsp.dev/rel/)。WinFsp 选择 **Core** 即可，不需要 Developer、Visual Studio 或 WSL。
2. 重新打开 PowerShell，以运行项目的普通用户执行：

```powershell
npm.cmd install -g bun
npm.cmd install -g @chaorenex1/omp-conductor@latest
node --version
bun --version
git --version
omp-conductor.cmd --help
```

把项目放在本地 NTFS 分区。将下列路径换成你的项目目录：

```powershell
omp-conductor.cmd --cwd 'C:\work\my-project'
```

如果 PowerShell 提示禁止运行 `npm.ps1` 或 `omp-conductor.ps1`，直接使用上面的 `.cmd` 命令，无需修改执行策略。

### Linux x64（Debian 12 / Ubuntu 24.04）

使用 glibc 系统，在当前用户可写的本地文件系统上运行。工作树需要支持 `flock` 和 `renameat2`，并且能读取 `/proc`。在 WSL2 中优先把项目放在 `~/projects`，而不是 `/mnt/c`。

```bash
sudo apt update
sudo apt install -y git fuse3 libfuse3-3 openssl
npm install -g bun
npm install -g @chaorenex1/omp-conductor@latest
node --version
bun --version
git --version
fusermount3 --version
test -c /dev/fuse && test -r /dev/fuse && test -w /dev/fuse && echo 'FUSE device accessible'
omp-conductor --help
```

如果没有输出 `FUSE device accessible`，先检查宿主机是否启用了 FUSE、当前用户是否有读写权限。容器还需要获准挂载 FUSE。不要用 `sudo omp-conductor` 代替权限配置。

```bash
omp-conductor --cwd "$HOME/projects/my-project"
```

Linux 上的协作锁只约束 Conductor。写回或提交期间，请暂停会写入真实工作树的格式化器、构建脚本和其他 Git 客户端。

### 可选：检查实际挂载

`--help` 只能检查启动入口。若团队启动时挂载失败，可对 npm 全局安装的程序执行 `--probe`。它会临时挂载并卸载一个空工作区，成功时输出以 `OMP-WORKSPACE 5 winfsp` 或 `OMP-WORKSPACE 5 fuse3` 开头的版本信息。

**Windows PowerShell**

```powershell
& "$(npm.cmd root -g)\@chaorenex1\omp-conductor\native\workspace\dist\win32-x64\omp-workspace.exe" --probe
```

**Linux**

```bash
provider="$(npm root -g)/@chaorenex1/omp-conductor/native/workspace/dist/linux-x64/omp-workspace"
"$provider" --probe
```

Linux 预编译程序需要 `libfuse3.so.3`（FUSE 3.10 或更高的 3.x 版本）和 `libcrypto.so.3`。如果提示缺少共享库，用 `ldd "$provider"` 查看缺项。只有 `libfuse3.so.4` 时，请安装发行版提供的 `.so.3` 兼容包，不要把不同版本的库强行软链接。

## 第一次使用

1. 选择一个可信的 Git 项目，建议先用测试分支。运行 `git status`，确认当前位于本地分支、没有待解决的合并冲突，并已配置 Git 提交身份。没有提交历史时，先核对 Conductor 提出的初始化方案。确认后用 `--approve-init=<方案的 SHA-256 摘要>` 重新启动并继续原目标，只授权这份方案。
2. 按上面的 `--cwd` 示例启动，或在项目根目录直接运行 `omp-conductor`。首次使用 OMP 时，在交互界面用 `/login` 登录模型服务，再用 `/model` 选择可用模型。已有可用配置时可以直接开始。
3. 用自然语言说明目标、限制和验收方式，例如：

   > 请修复搜索框清空后仍显示旧结果的问题，只修改搜索相关代码，补充回归测试。把修复留在真实工作树，不要提交 Git。最后告诉我改了哪些文件、实际运行了哪些测试。

4. 输入 `/team` 查看分组、实际执行、工单、交件和文件变化。Delivery 展示协调者的 Git 报告，不代表 Conductor 核实过 Git。可用 `git status` 核对工作树；协调者报告提交时，用 `git show <提交 ID>` 核对。

Conductor 使用当前 OMP 配置档的全局 `task.isolation.enabled`，不读取项目配置来切换模式。切换模式后仍能打开同一工作区；查看进度或恢复中断操作不会改变上一轮的模式。新协调者接手后按本次启动的设置运行，保留原目标和草稿。两种模式都使用挂载工作区和完整交付流程。挂载工作区不是安全沙箱。

## 分工与进度反馈

主会话为协调者取名，例如 `SearchLead`。协调者把共同约束放在 `task` 的 `context` 中，在 `tasks` 中为每位专家单独写明任务和可自行选择的方法。例如让 `ClearResults` 修复搜索，让 `EmptyInput` 检查清空操作。组是成员共享的挂载视图，不是 Git 分支；未指定组时使用默认组。不单设验收角色。

使用有意义的英文名称，字母开头，最多 32 个英文字母或数字，不用随机串或尾号区分同名成员。`tasks[].name` 是成员名；填写 `tasks[].agent` 可选用 OMP Agent 定义，省略则使用原生临时专家。具名专家保留 OMP 按定义实际提供的原生工具，临时专家保留 OMP 通用任务实际提供的工具；两者都追加 `board`、`board_query`、`team_todo`、`handoff` 和 `project` 的只读查询。协调者可用 `board_query({action:"roles"})` 查看角色定义；这不等于某项工具已在会话中启用。定义消失或发生变化时不会静默换人。
+
+协调者可以登记工单和关联实际执行、尝试或交件；不建工单也能派工和交件，修改或取消工单不会改变作业或作者身份。原生任务逐项返回：已受理不等于已入会，拒绝不会排队，结果不明则先核实原尝试。退出、出现空位和恢复会话都不会自动补派。预计文件范围只用于协作，不是权限清单；成员仍须遵守当前用户要求、原生工具权限和挂载边界，交件依据实际变更和作者。

检查未通过时，协调者根据实际结果继续、调整分工、补测或停止。工作区仍保护草稿；过期或失败的结果不能算通过。

协调者运行期间默认每 3 分钟记录进度，阻塞或里程碑也可触发报告。协调者可主动汇报，主会话可检查当前及历史报告并按编号给出建议。没有回复也可继续、汇报和结项。建议不等于用户指令或授权；用户发出的要求、暂停、恢复和停止仍有效，需要用户确认的操作仍须确认。

协调者和专家用 `team_todo` 各自维护计划。成员用 OMP 原生 IRC 向看板或原生名单中的准确 `agent://<成员 ID>` 地址直接发消息；可唤醒仍在任的空闲成员，不会新建尝试。接口协商、求助和结果通知不需要中转或签收。能力被宿主禁用时，按实际情况报告，不用项目工具替代或提升权限。遇到真实团队冲突，先核对最新文件和受影响区间，必要时找协调者决定；消息或决定不等于授权覆盖他人工作。

在 `/team` 的 Members 查看当前及历史计划，Tickets 查看分工记录，Executions 查看实际尝试、专家来源、该次依据的目标与条件版本，以及是否已过期。Changes 和 Evidence 分开显示文件落盘及检查证据；没有检查证据不代表已通过。没有计划或工单不影响查看实际活动。窄屏按 Enter 展开，按 ↑↓ 或 Page Up / Page Down 滚动。

要只调整某位专家负责的条件，可告诉主会话具体成员名和新要求，或使用 `/feedback`。协调者用当前 `revision`、原样保留的 `goalPlan.text` 和实际 `source:"feedback:<id>"` 更新，例如传入 `conditions:[{id:"search-cases",text:"验证快速清空时的结果",memberNames:["EmptyInput"]}]`，不改无关的全局约束与排除项。条件按 `id` 新增或替换，省略 `memberNames` 表示适用所有成员，`removeConditions` 只删除用户明确取消的条件。未修改的条件继续有效；受影响的旧尝试不再作为当前条件的证据。目标更新不会自动派工或改变原生工具权限。

Overview 分开显示当前目标、条件、来源和最新报告；被替代的启动原文标为历史。Reports 显示历史报告、Main 建议与用户指令；Delivery 单独展示协调者报告的 Git 结果和工作树状态。`project.complete` 只登记当前目标版本的完成事实，新版本不会继承该标记。需要改变报告间隔时，启动前设置环境变量 `OMP_CONDUCTOR_REPORT_SECONDS` 为正整数秒数。

## 视图同步与文件交付

真实工作文件变化会同步到各组视图，不必手动刷新，也不等消息送达。正在写入的视图可能仍显示待同步，其他组不必等它。系统只向协调者提示核实过的外部变化，消息只列项目相对路径：移动列出两端，删除列出原路径。原样保存和团队写回不发这类提示。协调者决定忽略、合并或转告；收到消息的人自行判断是否重读。已读过的内容不会随视图更新，旧编辑若不再安全会要求重读。

未记录为团队片段的变化按用户改动处理。即使在同一行，互不重叠的修改也会保留；只在实际冲突区间内以用户修改为准。Git 的跟踪和忽略规则限制可提交内容，不限制挂载中的普通工作文件同步。已跟踪项即使后来被忽略仍可提交，忽略的未跟踪项不自动纳入。Git 不会仅凭文件名识别凭据。

专家用 `handoff` 的 `ready` 交付中间文件批次，用 `submit` 交付最终结果或纯报告，用 `blocked` 报告障碍。没有可交文件的 `ready` 返回 `NO_CHANGES`，不会封存尝试。最终交件可用 `batchId` 引用本人已落盘的中间批次，不同时选择文件，也不重复落盘。文件成果以专家的实际变更、共同输入和最新工作树做三方合并；成功即落盘、核实并同步，不另选共享或写回，也不读取用户是否允许 Git 提交。遇到不能安全合并的内容会保留双方版本；纯报告、未交私稿和阻塞报告不落盘。文件交件不改变 Git 索引或分支。

协调者在真实项目中使用宿主提供的原生工具（例如通过 `bash` 调用 Git），核对起点、当前分支、父提交、索引、真实文件、项目范围和检查证据。除非用户明确禁止提交，否则就绪后把范围内用户和团队的工作树终值一次提交到本地分支，纳入未被忽略的新文件，不另存暂存中间版，也不改范围外索引。明确禁止时报告 `not_committed`；确实无净变化时报告 `no_change`，不造空提交。只有直接从 Git 核实提交 ID、父提交和树内容后才报告 `committed`。工具不可用、失败或结果未核实时报告 `blocked`。没有协调者调用 Git，就没有提交；结项、退出和恢复不会补交。

在目标中写明需要运行的检查及其适用输入，协调者安排实际检查并报告结果。Evidence 会显示已有目标保留的具名检查、适用范围和已有证据。启动或恢复时可用 `--checks-file=<绝对路径>` 提供可信定义；升级保留的未绑定检查可以补上定义，已有绑定不会被替换。只用自己信任的 JSON，键是检查名，值是可执行文件的绝对路径和参数组成的数组，例如 `{"typecheck":["/usr/bin/node","scripts/check.mjs"]}`。传入定义不会自动登记或执行新检查。最终内容与已检查的输入不同时，协调者核对实际差异，按有效要求补测；没有相应能力时如实说明，不能把开发版本的结果当成最终输入的检查结果。

## 会话命令与恢复

下列命令在 Conductor 主会话中输入，不是 PowerShell 或 Bash 命令。

| 命令 | 作用 |
| --- | --- |
| `/team` | 只读查看团队进度、报告与反馈、阻塞原因和交件记录。 |
| `/feedback 先修复复现用例，暂不改接口` | 向运行中的团队补充要求。 |
| `/feedback pause`、`/feedback resume` | 暂停或继续当前团队的工作。 |
| `/feedback stop` | 请求停止团队，不会撤销已经写回的文件。 |
| `/reconcile status` | 查看中断的工作区操作和落盘状态；不核对协调者的原生 Git 提交。 |
| `/reconcile` | 在旧协调者和作业停止后，核对并恢复中断的操作。 |
| `/team-history` | 查看已归档的目标及编号；可给出编号查看更早的页面。协调者报告的 Git 结果和旧版回执分开显示；没有回执不等于没有交付。 |
| `/team-history legacy [编号]` | 只读列出近期升级归档，或按目标编号查看摘要。旧记录不会触发派工或阻止交付。 |
| `/export-team --goal=12 <空目录绝对路径>` | 从有可导出 Git 树记录的归档导出到空目录。原生 Git 报告本身不生成导出记录。将 `12` 换成实际编号。 |

**异常退出后**，从原项目路径重新启动，先运行 `/reconcile status`。若没有需要接管的协调者，直接告诉主会话“继续上次未完成的目标”。旧数据在新协调者接手时升级，不需要反复运行 `/reconcile`。

若有中断的操作，确认旧进程已停止后再运行 `/reconcile`。如果提示需要确认丢弃草稿或终止部分落盘，先核对文件范围。旧格式的在途操作可能需要先用原版本恢复。如果原生 Git 提交结果不明，先从真实分支、提交历史、索引和工作树核实，不要盲目重试。不要删除 `.omp/conductor` 或直接重跑整个任务。
