# OMP Conductor

在终端里把一个开发目标交给 OMP 团队：主会话选择协调者，协调者按实际需求创建分支、分配专家和工单，并安排没有参与生产的专家独立验收。你可以在主会话里查看进度、调整方向和暂停任务。

**交件会修改真实工作树。** 同组专家共享草稿，不同组的草稿相互隔离。交件通过检查后，Conductor 会把改动写回项目；结项时只将经过验证的团队净改动提交到原本地分支。没有净改动时不创建空提交，也不会自动推送远端。

## 安装

[从 npm 安装](https://www.npmjs.com/package/@chaorenex1/omp-conductor)的 `0.4.0` 同时包含 Windows x64 和 Linux x64 工作区程序，不用自行编译，也不用单独全局安装 `omp`。系统仍需提供对应的文件系统驱动。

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

Linux 上的协作锁只约束 Conductor。交件和结项期间，请暂停会写入真实工作树的格式化器、构建脚本和其他 Git 客户端。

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

1. 选择一个可信的 Git 项目，建议先用测试分支。运行 `git status`，确认当前位于本地分支、没有待解决的合并冲突，并已配置 Git 提交身份。没有提交历史时，Conductor 会先提出初始化方案；只有明确授权后才会创建首次提交。
2. 按上面的 `--cwd` 示例启动，或在项目根目录直接运行 `omp-conductor`。首次使用 OMP 时，在交互界面用 `/login` 登录模型服务，再用 `/model` 选择可用模型。已有可用配置时可以直接开始。
3. 用自然语言说明目标、限制和验收方式，例如：

   > 请组织团队修复搜索框清空后仍显示旧结果的问题。只修改搜索相关代码，补充回归测试，由另一位成员独立验收，最后报告本地提交和测试结果。

4. 输入 `/team` 查看分组、任务和验收进度。结项后在项目目录运行 `git log -1 --oneline` 和 `git status`，核对本地提交及保留的个人改动。

Conductor 使用当前 OMP 配置档的全局 `task.isolation.enabled`，不读取项目配置来切换模式。两种模式都使用挂载工作区和完整交付流程，不需要额外的环境开关。挂载工作区不是安全沙箱。

## 分工与进度反馈

主会话为协调者取名，例如 `SearchLead`。协调者决定需要哪些逻辑分支、每位专家在哪个分支工作、要做什么和怎样验收。例如可以在 `SearchFlow` 中让 `ClearResults` 修复问题，让 `EmptyInput` 检查清空操作。没有预设的专家职责或固定分支。逻辑分支不是新建的 Git 分支。

团队共用一套短名称：推荐有意义的英文 CamelCase，字母开头，最多 32 个英文字母或数字，不区分大小写，不能用随机串或尾号区分同名成员。改派已启动的工作时，先完成交接，再建后续工单；旧贡献和证据保留原归属。

协调者运行期间默认每 3 分钟自动报告进度。阻塞、重要决策和交件会提前触发报告；协调者也可以主动报告。主会话对照当前工单、交件和验收记录调查后，确认进度或要求调整。协调者落实调整并提交新证据后，主会话必须复查，才能结项。此反馈不等于用户授权。上份报告尚待处理时不会重复催报，期间的变化合并到下一次报告。

在 `/team` 的 Overview 查看最近报告和待处理事项，在 Decisions 查看近期报告、证据和反馈。需要改变间隔时，启动前设置环境变量 `OMP_CONDUCTOR_REPORT_SECONDS` 为正整数秒数。

## 会话命令与恢复

下列命令在 Conductor 主会话中输入，不是 PowerShell 或 Bash 命令。

| 命令 | 作用 |
| --- | --- |
| `/team` | 只读查看团队进度、报告与反馈、阻塞原因和交件记录。 |
| `/feedback 先修复复现用例，暂不改接口` | 向运行中的团队补充要求。 |
| `/feedback pause`、`/feedback resume` | 暂停或继续当前团队的工作。 |
| `/feedback stop` | 请求停止团队，不会撤销已经写回的文件。 |
| `/reconcile status` | 查看中断的工作区、落盘和 Git 交付状态。 |
| `/reconcile` | 在旧协调者和作业停止后，核对并恢复中断的操作。 |
| `/team-history` | 查看已归档的目标及编号。 |
| `/export-team --goal=12 <空目录绝对路径>` | 将指定归档的已验证文件树导出到空目录。将 `12` 换成实际编号。 |

**异常退出后**，用原项目路径、原 OMP 配置档和相同的隔离设置重新启动。先运行 `/reconcile status`，确认旧进程已停止后再运行 `/reconcile`。如果提示需要确认丢弃草稿或终止部分落盘，先核对文件范围。恢复完成后，告诉主会话“继续上次未完成的目标”。不要删除 `.omp/conductor` 或直接重跑整个任务。
