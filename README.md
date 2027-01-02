# OMP Conductor

OMP Conductor 让多名 AI 助手在同一个项目里并行开发。你在主会话里提出需求，协调者负责分工和验收，团队在独立工作区里修改和测试代码，交付时再写回项目。

## 安装

先安装 [Node.js](https://nodejs.org/zh-cn/download) 22 或 24 LTS（含 npm）。无需单独安装 OMP 或 Bun。

### Windows x64

安装 [Git for Windows](https://git-scm.com/download/win) 和 [WinFsp 2.x](https://winfsp.dev/rel/)（选择 **Core** 即可），然后重新打开 PowerShell：

```powershell
npm.cmd install -g @chaorenex1/omp-conductor@latest
omp-conductor.cmd --version
```

用普通权限运行 `omp-conductor`。每个团队挂载工作区时，Windows 会请求以当前用户的管理员权限启动一个 `omp-workspace.exe`。它负责挂载和卸载，不再启动额外的挂载助手。Git 和项目文件操作仍使用普通用户权限。

### Linux x64（Debian 12 / Ubuntu 24.04）

```bash
sudo apt update
sudo apt install -y git fuse3 libfuse3-3 openssl libsqlite3-0
npm install -g @chaorenex1/omp-conductor@latest
omp-conductor --version
```

## 使用

在 Git 项目根目录打开终端，运行 `omp-conductor`（Windows PowerShell 用 `omp-conductor.cmd`）。首次使用时，输入 `/login` 登录，再用 `/model` 选择模型。

新团队从当前 Git 提交开始工作。如果任务依赖尚未提交的代码，请先提交这些改动。

直接描述你要完成的任务，例如：

> 请组建团队修复搜索框清空后仍显示旧结果的问题。安排一人修复，另一人补充回归测试。测试通过后把修改写回项目，不要提交 Git。

**默认情况下，主会话会将验证通过的改动提交到本地 Git。** 如果只想查看修改，像示例一样注明「不要提交」。推送需要另行指示。

### 查看进度和调整任务

在主会话中输入 `/team` 查看成员、任务、变更和交付结果。假设看板上的团队名是 `SearchTeam`，可以这样调整任务：

| 命令 | 作用 |
| --- | --- |
| `/feedback SearchTeam 也要测试快速连续输入` | 补充要求 |
| `/feedback SearchTeam pause` | 暂停团队 |
| `/feedback SearchTeam resume` | 恢复团队 |

如果会话意外中断，重新打开同一个项目，输入 `/reconcile status` 查看恢复建议。
