# OMP Conductor

主会话（Main）留在真实项目目录，用 OMP 原生 `task` 把工作交给一名或多名协调者。每名协调者带一支独立团队，负责派工、处理阻塞、按证据验收和安排返工。共享接口、集成代码、测试脚本和合并后的验证也由专家承担。同组专家共享一条虚拟分支和同一个工作目录，不同组的改动相互隔离。各组的成果合入本队的虚拟主线。主线和分组分支挂载为普通目录，不是 Git 分支，也不是安全沙箱。

**专家交件只更新所属团队的虚拟主线。** 协调者明确发起团队交付才会写回真实项目。Git 提交是另一步：协调者按用户指示在真实仓库操作，Conductor 不自动提交、不推送，也不独立核验协调者的 Git 报告。

## 安装

[从 npm 安装](https://www.npmjs.com/package/@chaorenex1/omp-conductor)时，Windows x64 和 Linux x64 使用随包分发的工作区程序，不用自行编译，也不用单独全局安装 `omp`。系统仍需提供对应的文件系统驱动。本文描述仓库当前的用法；已发布的旧包可能不同。

两个平台都需要 [Node.js](https://nodejs.org/zh-cn/download)（推荐 22 或 24 LTS，含 npm）和 Git。新版发行包内置 Bun 运行时，安装后用 `omp-conductor --version` 查看应用版本。旧版和源码运行仍需 [Bun](https://bun.sh/docs/installation) ≥ 1.4.4。

### Windows x64（PowerShell）

1. 安装 [Git for Windows](https://git-scm.com/download/win) 和 [WinFsp 2.x](https://winfsp.dev/rel/)。WinFsp 选择 **Core** 即可，不需要 Developer、Visual Studio 或 WSL。
2. 重新打开 PowerShell，以运行项目的普通用户执行：

```powershell
npm.cmd install -g @chaorenex1/omp-conductor@latest
node --version
git --version
omp-conductor.cmd --help
```

把项目放在本地 NTFS 分区。挂载使用目录，不占用额外盘符。将下列路径换成你的项目目录：

```powershell
omp-conductor.cmd --cwd 'C:\work\my-project'
```

如果 PowerShell 提示禁止运行 `npm.ps1` 或 `omp-conductor.ps1`，直接使用上面的 `.cmd` 命令，无需修改执行策略。

### Linux x64（Debian 12 / Ubuntu 24.04）

使用 glibc 系统，在当前用户可写的本地文件系统上运行。工作树需要支持 `flock` 和 `renameat2`，并且能读取 `/proc`。在 WSL2 中优先把项目放在 `~/projects`，而不是 `/mnt/c`。

```bash
sudo apt update
sudo apt install -y git fuse3 libfuse3-3 openssl libsqlite3-0
npm install -g @chaorenex1/omp-conductor@latest
node --version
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

`--help` 只检查启动入口。若挂载失败，可对 npm 全局安装的工作区程序执行 `--probe`。它在临时目录核对内容库读写、挂载和卸载，不读取项目文件。当前程序成功时输出 `OMP-WORKSPACE 12`、挂载后端和能力标记，其中包含 `directory-mount-v1`、`writer-release-v1` 和 `mount-idle-v1`。

**Windows PowerShell**

```powershell
& "$(npm.cmd root -g)\@chaorenex1\omp-conductor\native\workspace\dist\win32-x64\omp-workspace.exe" --probe
```

**Linux**

```bash
provider="$(npm root -g)/@chaorenex1/omp-conductor/native/workspace/dist/linux-x64/omp-workspace"
"$provider" --probe
```

Linux 预编译程序需要 `libfuse3.so.3`（FUSE 3.10 或更高的 3.x 版本）、`libcrypto.so.3` 和 `libsqlite3.so.0`。缺少共享库时可用 `ldd "$provider"` 查看缺项。只有 `libfuse3.so.4` 时，请安装发行版提供的 `.so.3` 兼容包，不要把不同版本的库强行软链接。Linux 源码构建也需要 `libsqlite3-dev`；Windows 和 macOS 使用系统 SQLite。

## 用 Docker 构建 npm 发行包

在仓库根目录运行 `npm run build`（或 `docker buildx bake release`）。需要运行 Linux 容器的 Docker 和 Buildx。构建会为 Windows x64 和 Linux x64 编译应用和工作区程序，生成一个 `dist/*.tgz`。默认使用 `package.json` 的版本；可通过环境变量 `RELEASE_VERSION` 指定试用版号，例如 `0.6.0-beta.5`，不修改源码版本。

用 `npm install -g <生成的 .tgz 路径>` 安装。不要直接从源码目录发布。Windows 应用图标来自 `assets/pelican.ico`，原图为 `assets/pelican.svg`。两个平台仍需安装对应的文件系统驱动；在目标机器上用上面的 `--probe` 检查挂载。开发时仍可用 `bun run build:workspace` 只构建本机工作区程序。

## 第一次使用

1. 普通 OMP 会话启动不需要团队驱动或 Git 仓库。派工时才检查工作区组件和文件系统。新项目运行 `git init` 后即可派工，无需首个提交。若此前因未建仓派工失败，用原协调者名称重试即可。已有项目用 `git status` 确认当前在本地分支上，且没有待解决的合并冲突。Conductor 不自动建仓或提交。
2. 按上面的 `--cwd` 示例启动，或在项目根目录直接运行 `omp-conductor`。首次使用 OMP 时，在交互界面用 `/login` 登录，再用 `/model` 选择模型。
3. 说明目标、限制和验收方式，例如：

   > 请修复搜索框清空后仍显示旧结果的问题，并补充回归测试。把经检查的修复交付到真实工作树，不要提交 Git。最后告诉我哪些文件实际写回、哪些测试运行过。

4. 输入 `/team` 直接查看成员，优先打开本会话正在运行的团队。按 `T` 打开团队总览，每次派工以实际协调者名称单独列出。选中后按 Enter 切换，Esc 取消。历史派工只读，续派仍共用虚拟主线和分支。`/team <team-name>` 可直达，同名时优先打开当前派工。用左右键或 `1`–`5` 切换成员、任务、变更、交付和记录，`/` 筛选，Enter 展开详情，`L` 查看关联项。专家详情区分本人任务和本批共享简报；团队目标、协调者派工和团队简报见协调者详情。

Conductor 作为扩展与 OMP 的全局插件、项目扩展和钩子一起加载。已安装并启用 OMP Dream 时，直接在持久主会话中输入 `/dream status`。无需重复指定扩展路径。项目扩展可以运行代码，请在可信目录启动。

配置、提示词和会话入口沿用 OMP 的规则，包括 `PI_CONFIG_FILES`、`--config`、`-e` 和 `--hook`。`--no-extensions` 只加载显式指定的扩展（含 Conductor），`--trusted-extension` 使用指定清单及 Conductor，`--no-tools` 不加载任何扩展。团队派工需要两层子任务，`task.maxRecursionDepth` 未配置时默认为 2，显式设置优先。

推测性启动由 OMP 的 `task.speculativeLaunch` 设置和原生授权决定。使用 `--print` 时，如需等待后台任务，请显式传入 `--wait-async`。

主会话保留 OMP 的 `APPEND_SYSTEM.md` 加载规则：优先使用项目级文件，找不到时才使用用户级文件（默认 `~/.omp/agent/APPEND_SYSTEM.md`）。Conductor 在其后追加 Main 指令，无需手动引用。

Conductor 按角色追加职责和判断标准。Main 负责用户沟通与核实结果，协调者负责派工、验收和交付，专家负责执行与交件。操作说明随工具提供：例如专家的 `project` 只说明目标和历史查询。依赖原生消息或 `eval` 的操作说明仅在对应能力可用时加入。

## 分工、名称与进度

**同一个 Main 可以同时或先后启动多个团队。** 可以在一次原生 `task` 中派出多名协调者（包括流式派工），也可以分次派工。不同 Main 也能在同一项目中并行工作。各队的工作区、目标历史、报告和未交付成果相互独立。需要共用一条虚拟主线时，由同一协调者用 `group` 在队内分组。

- **新建团队**：省略 `tasks[].name` 让系统自动分配新名称，或指定项目内未占用的名称。例如，调研队已按“只交报告”完成任务，后续编码可另开团队，带上调研结论和本次要求。
- **继续原团队**：使用看板上的协调者名称，大小写必须完全相同。先核实该队的租约、恢复状态和用户指令。续派保留工作区、草稿和用户条件，按本轮派工更新目标和简报。已有目标会生成新版本，旧版本的完成记录不计入本轮。用 `project({action:"history"})` 查看历次派工与目标版本。

新名称使用 PascalCase，不加连字符。例如协调者 `SearchTeam` 对应虚拟主线 `SearchMain`，组名 `ResultsBranch` 就是实际分支名，专家名为 `QueryFixExpert`。名称以英文字母开头，只含英文字母和数字，含后缀在内，团队和分组最多 32 个字符，专家最多 48 个。看板、监督和恢复工具用同一个 `teamName`，例如 `board({teamName:"SearchTeam"})`。`tasks[].agent` 可选用 OMP Agent 定义，其原生工具范围不变。例如 `scout` 可以读文件，但不能写文件。

团队名和专家名以 OMP 实际分配的名称为准，包含自动追加的编号。例如协调者地址为 `agent://SearchTeam-2` 时，查询使用 `teamName:"SearchTeam-2"`。`teamTask` 是 Main 本轮给协调者的 `tasks[].task` 原文。`projectGoal` 是本批共享的 `task.context`，省略或只有空白时使用该队的 `teamTask`。这两项不是从主会话首条或末条用户消息提取的原话。

协调者用 `group({action:"create",name:"ResultsBranch",memberNames:["ClearResultsExpert","SearchTestsExpert"]})` 组织专家，再用原生 `task` 并行派工。`task.context` 只发给本批成员，写明共同目标、约束、输入版本、谁提供什么给谁、已定接口、待协商问题和共同验收标准。各自的 `task` 只写个人职责。开工后由相关专家通过原生 IRC 直接协商；后续批次和续派不会自动继承前一批的上下文，派工者要带上最新结论和已保存的成果引用。组和工单本身不会派工、取消作业或改变工具权限。协调者可用 `board_query({action:"roles"})` 发现角色定义。

协调者和每位专家各自维护 `team_todo`。每份计划分为**阶段 → 具体步骤**，例如 `team_todo({op:"init",list:[{phase:"修复",items:["清空旧结果","取消旧请求"]},{phase:"验证",items:["复测快速输入","检查空结果"]}]})`。列表顺序只用于展示，可以跨阶段并行、任意顺序完成。`start` 可选，已完成的步骤可直接标记 `done`，不会自动切换其他步骤。用 `team_todo({all:true})` 或 `/team` 的成员详情查看各自进度。

专家先用 `team_todo` 如实更新工作和验证进度，再用 `handoff` 最终交件或报告阻塞。交件和确认回执不列为计划步骤。计划不必全部完成，交件结果以回执为准。

Main 用 `board({})` 查看各队名称、当前目标 `goal` 和进度。总览没有统一的 `projectGoal`。用 `board({teamName})` 查看指定团队的 `projectGoal`、`teamTask` 和当前目标版本；未登记版本时，`goal` 就是该队的启动派工。若该队不归本会话管理，`owned:false` 表示只能读取，`liveJobEvidence:"unverified"` 表示没有核实该队当前的原生作业。团队关联在协调者成功登记本轮后建立，读取不会接管该队或取得控制权限。

看板区分原生作业受理、目录准备、成员入场、取消待确认和资源清理。先核对原作业及其阻塞，不要遇到长等待就重复派工。作业所有者可用 `write({path:"proc://<当前原生作业 ID>/kill",content:""})` 请求取消；请求送达、作业终止和资源释放是不同的事实。取消不会撤销已合入或写回的成果。

子任务进入自动重试、恢复、重试失败或异常退出时，运行时通过原生 IRC 通知直属上级：专家通知协调者，协调者通知 Main。同一轮连续重试合并提醒。上级根据当前作业和交件记录决定如何处理，提醒本身不会取消或重派任务。

团队沟通统一用 OMP 原生 `write`，正文自由书写。协调者从 `board({})` 取 `members.main.address`，直接向 Main 说明进展、阻塞、验证证据和交付结果。Main 把建议或未通过的检查发回协调者，协调者处理后回告结果。没有定时汇报，也不需要确认已读才能继续。

- Main 通知所有可见成员（包括协调者和专家）用 `write({path:"agent://all",content:"…"})`。只通知协调者、指定团队，或名单里还有无关成员时，用 `board({action:"directory"})` 选出收件人，按返回的 `address` 逐个发送。
- 协调者通知全队时，用 `board({action:"directory",teamName:"SearchTeam"})` 查自己的团队，逐个发给有地址的专家。专家也可直接联系协调者和其他专家。仅 Main 可以全局广播。
- 按原生回执检查送达情况，只补发给未送达的成员。消息不代表授权、交件或实际写回。用户指令与暂停、停止、恢复仍走 `/feedback`。原生消息不可用时，通过任务结果或交件传递信息。

团队详情用 `1`–`5` 或 ← → 切换「成员、任务、变更、交付、记录」，用 ↑ ↓ 选择、`/` 筛选、Enter 查看详情，Esc 返回。保留了报告原文时，可把团队详情中该尝试或旧交件的 `reportDetail` 原样传给 `board_query`。有 `value` 即读完，否则按 `next` 继续，将 `chunk` 按 UTF-16 偏移拼接后解析 JSON。版本改变时按 `restart` 重读，不混用分块。摘要不是报告原文；`board_query({teamName,action:"history"})` 读旧版承诺而不是执行报告。

## 成果在哪里

团队启动时记录真实仓库、当前分支、HEAD 和当时实际可见的文件。团队从实际工作树开始，而不是从 HEAD 或 Git 索引复制一份；用户已有暂存、未暂存或未跟踪的文件不算团队新成果。新组从本队已保存的主线分叉。同组成员能直接看到彼此未保存的编辑，写同一文件前先协商。未分组的专家共用 `DefaultBranch`；同一专家列在多个组时须先明确归属。修改名单不会移动运行中的专家，中断续派沿用原分支。已有分支不会因为主线前进、另一队交付或真实工作树后来变化而自动更新。挂载和控制数据不进入成果。

| 操作 | 效果 |
| --- | --- |
| 专家 `handoff({outcome:"ready",paths?,summary,evidence?,opKey?})` | 只保存组内选定文件的净变化，不合入主线。可以继续开发。 |
| 专家 `handoff({outcome:"submit",kind:"files",paths?,summary,evidence?,opKey?})` | 先保存选定净变化，再把该组所有待合入的提交（包括同组其他人保存的内容）合入本队主线。不要求先 `ready`。省略 `paths` 选择全部当前改动；`paths:[]` 只提交已保存的成果。未选草稿不变。 |
| 专家 `handoff({outcome:"submit",kind:"report",summary,evidence?,opKey?})` 或 `handoff({outcome:"blocked",summary,evidence?,opKey?})` | 只记录报告或阻塞。不保存、不合入也不删除其草稿或待交提交。 |
| 协调者 `project({action:"save",paths?,opKey?})` | 保存虚拟主线的选定改动，之后新分叉可看到该版本。 |
| 协调者 `project({action:"deliver",paths?,opKey?})` | 将虚拟主线中选定且未交付的变化合入真实工作树。省略 `paths` 选择全部可交付变化，`paths:[]` 不选择任何路径。草稿、尚未合入主线的专家提交和其他团队未交付的成果不在范围内。 |
| 协调者 `project({action:"complete",revision})` | 只登记当前目标版本的完成事实。不会自动交付，下一版本也不会继承该标记。 |

分支提交只记录本次提交者，不逐条追踪工具调用或给每次写入署名。检查点用于恢复，不等于提交。无净变化不造空提交；未选文件和后续写入留在原工作树。

不同组在相同路径新建相同目录时，虚拟主线可以合并目录下互不冲突的文件；同名文件的内容冲突仍需处理。发生冲突时保留已保存的分支成果，主线不会接收半份冲突批次。在回执或 `board_query({teamName,action:"conflicts",groupId})` 中查看路径、范围和双方输入。专家可在原分支调整后用新 `opKey` 重交；相同请求使用原键读取结果或继续未结操作。

团队交付会与真实工作树重新比较，保留可独立合并的用户或其他队修改。真实目录可能只写回一部分；用 `board_query({teamName,action:"delivery",key})` 核对实际 `written`、已接纳 `accepted`、`remaining` 与 `conflicts`，不能把部分效果当成整批成功。此类交付中断后，`/reconcile` 只核对已发生的写回；协调者随后明确用原 `opKey` 和路径选择重试，才会按批次原有的主线版本继续可交付的路径。解决冲突后的新成果用新键交付。消息、退出或停止不会发起新的交付。

### Git 与检查

只有按用户指示需要提交时，协调者才使用 OMP 原生 `eval` 的 `commit.draft({repo: realRepository})`，把 `repo` 明确指向 `project({action:"baseline"})` 的真实 `repository`，而不是挂载目录。Conductor 写回的变化不一定自动进入草稿选择；协调者检查候选，用草稿的 `take` 等方法只选约定的文件或变更区间，保护其他用户和团队的暂存、未暂存和未跟踪内容。同文件混合修改也不能整文件盲选。不能安全选择时报告阻塞，不创建空提交、不推送。协调者核实真实提交、父提交和树后才报告 `committed` 与提交 SHA；也可报告 `not_committed`、`no_change` 或 `blocked`。这些都是协调者自报的结果，可用 `git status` 和 `git show <提交 ID>` 核对。

在目标中写明要运行的检查及其输入。不同分支上的通过结果不能替代对最终合并内容的检查。可用 `--checks-file=<绝对路径>` 提供可信的保留检查定义，例如 `{"typecheck":["/usr/bin/node","scripts/check.mjs"]}`；键是检查名，值为绝对可执行路径和参数数组。定义不会自动登记或执行新检查。缺少定义或实际证据时应如实报告。

## 会话命令、恢复与清理

这些命令在 Conductor 主会话中输入，不是 PowerShell 或 Bash 命令。`<team-name>` 是 `/workspace` 显示的协调者名称，区分大小写。例如 `/team SearchTeam`、`/feedback SearchTeam pause`、`/reconcile SearchTeam`。多队时不会隐式选中某队来恢复或写入反馈。

| 命令 | 作用 |
| --- | --- |
| `/team`、`/team <team-name>` | 查看项目或指定团队进度。 |
| `/feedback <team-name> [direction] <文本>` | 为指定团队追加要求；例如先修复复现用例，暂不改接口。 |
| `/feedback <team-name> pause`、`/feedback <team-name> stop`、`/feedback <team-name> resume` | 暂停、请求停止或恢复指定团队，不撤销已有写回。 |
| `/reconcile status [<team-name>]` | 只读查看全部或指定工作区的所有者、已确认检查点、未结操作和下一步。 |
| `/reconcile <team-name>` | 在旧协调者和作业停止后，核对并恢复指定工作区的中断操作。若团队名与子命令重名，用 `/reconcile recover <team-name>`，例如 `/reconcile recover status`。 |
| `/reconcile abort <digest> [<team-name>]`、`/reconcile discard <digest> [<team-name>]` | 核对恢复报告中的准确范围和摘要，由用户确认终止支持的未结批次或丢弃未确认尾部。 |
| `/workspace [list]` | 列出本项目工作区、团队、状态、最后活动、占用和未交付成果。 |
| `/workspace clean <team-name>`、`/workspace clean --closed`、`/workspace clean --before <ISO timestamp>` | 预览并按用户确认清理指定工作区，或筛选已结束、指定时间前未活动的工作区。 |
| `/workspace reclaim` | 确认后重试此前已获准的私有检查点清理，并在保护允许时回收未引用对象。不移除工作区。 |
| `/team-history [编号]`、`/team-history legacy [编号]` | 查看归档与升级保留的历史。协调者自报的 Git 结果与旧回执不同。 |
| `/export-team --goal=12 <空目录绝对路径>` | 从有可导出 Git 树记录的旧归档导出；将 `12` 换为归档编号。Git 报告本身不会生成导出记录。 |
| `/collect-team` | 所有目标、作业、挂载和读取保护结束后，预览并确认回收未引用对象。不移除工作区，也不重试未完成的私有检查点清理。 |

只调整一位专家的条件时，可在反馈中写明专家名称和新要求。协调者用当前 `revision` 和记录的 `source:"feedback:<id>"` 更新条件，例如 `conditions:[{id:"search-cases",text:"验证快速清空时的结果",memberNames:["SearchTestsExpert"]}]`，同时保持 `goalPlan.text` 和不受影响的条件不变。更新后的条件不能用已过期的尝试证明；目标更新也不会自动派工。

**AI 恢复工具**：Main 用 `board_query({action:"recovery",teamName})` 读取状态，再用 `reconcile({teamName})` 恢复指定工作区，无需代输斜杠命令。若原生任务结束后仍有句柄或映射阻止卸载（`VIEWS_BUSY`），提示会显示团队名和占用路径样例。关闭相关文件、目录或映射后，仍在运行的原 Main 会在收到释放通知时重新核对租约、写入和检查点，自动重试正常卸载。若系统仍报告忙碌，可在原 Main 再次调用工具或执行 `/reconcile recover <team-name>`。不会强拆挂载、跳过租约检查或自动重派。终止旧批次或丢弃未确认尾部仍需用户核对并确认。

**异常退出后**，从真实项目目录重新启动，先运行 `/reconcile status`。Main 也可用 `board_query({action:"recovery",teamName})`，或用 `board_query({action:"diagnostics",teamName,groupId})` 查看本地阻塞和下一步。诊断证据存于项目的 `.omp/conductor/state.db`，查询不会自动上报、接管租约或启动挂载。没有进展记录不等于某一步卡住；会话结束也不等于资源已释放。旧所有者和作业停止后按报告恢复未结操作；没有未结事项时，使用原协调者的确切 `name` 继续团队。若团队明确收到过停止指令，先为该队记录 `resume` 再派工。已丢失名称证据的旧团队不要猜测名称。

旧记录继续保留：旧版已落盘回执不解释为新版分支提交；原共享草稿按原范围保全，不猜测个人归属。未结旧写回应按原证据恢复。状态不明时不要重发整批，必要时按原格式提示使用旧版处理未结操作。真实 Git 结果不明时检查真实分支、提交、索引和工作树，不要盲目补交。不要删除 `.omp/conductor` 或重跑整个任务。

**退出不是清理。** `/workspace clean` 先预览将失去的私有草稿、分支提交、未交付主线成果和恢复数据，以及预计释放量。取消或无交互确认时只预览；未获明确丢弃同意的条目不删除。活跃、不能确认已停用或仍有未结操作的工作区不能清理；预览后重开或新增改动需要重新确认。清理不影响真实项目、已交付文件和 Git。其他团队或历史仍引用的内容会保留。报告分列逻辑移除量、SQLite 可复用空间和实测释放量。清理中断时，尚未移除的工作区需要重新预览；已批准但未完成的检查点删除可用 `/workspace reclaim` 重试。只需回收未引用对象时可用 `/collect-team`，不强停其他团队来释放空间。
