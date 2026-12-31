# Acceptance Test Plan — Git 基线与虚拟工作区存储减量
type: test-plan

这是实施后的验收计划，不是测试结果。命令使用 Bash、项目锁定的 Bun 依赖及本机 Git。先执行 `bun run check` 和 `bun run build:workspace`，后者应完成本机挂载探测。`git-baseline.test.ts`、`native-clone.test.ts` 和下列过滤名由 [实施任务](tasks.md) 提供，目前未执行。每条命令须退出 0、实际运行所列用例，保存标准输出、错误和断言证据；未匹配、仅跳过或缺少对应宿主均记未验证。

所有写入、损坏、切换分支和清理仅在测试新建的临时仓库中进行。用独立 Git 命令和真实目录读取建立预期，不用被测代码计算预期。挂载用例覆盖 Windows、Linux 和 macOS 可用后端；克隆按实际卷能力单列。测试应对失败路径使用可控时序，不靠固定等待时间判断成功。

## T-A01: [REQ-001] 提交、索引与磁盘各不相同
- Steps: 提交 `a=base`、`b=tracked` 和可执行文件，暂存 `a=index` 及新文件，再写 `a=disk`、删除本地 b，添加忽略 b 的规则、普通未跟踪文件和忽略的构建目录。通过真实派工读取挂载和初始清单；记录启动前后 Git 状态和采集访问清单。
- Expected: 团队读到 base 和 tracked，保留提交模式，不见仅暂存新增、未跟踪及构建内容。没有为建立基线递归读取构建目录；用户分支、索引和磁盘内容不变。
- Verify: command
- Command: `OMP_CONDUCTOR_LIVE=1 bun test tests/git-baseline.test.ts -t 'head input separation'`

## T-A02: [REQ-001] 空树、项目范围和采集中换分支
- Steps: 分别从未建仓目录、已有暂存文件的无首提仓库及关联工作树的子目录启动。在枚举提交后、接受前切换到文件组合不同的分支。另在成功派工后提交新版本，分别续派和创建新队。
- Expected: 非 Git 拒绝；无首提只见空树及可用的根规则，不生成提交。子目录看不到外部文件。竞争时拒绝或重采完整新版本，摘要和内容一致。旧队续派仍见原内容与草稿，新队见新的本地提交，无远端访问。
- Verify: command
- Command: `OMP_CONDUCTOR_LIVE=1 bun test tests/git-baseline.test.ts -t 'commit boundary and resume'`

## T-A03: [REQ-002] 仅复制根 .gitignore 文件本身
- Steps: 给提交版、暂存版和本地版规则写不同内容，本地版含 CRLF、否定规则和无末尾换行。放入匹配的缓存文件并改动嵌套规则。按相同提交、不同本地规则连续建队；另测根文件仅本地存在、零字节、只在提交中存在、两处都缺失。
- Expected: 每队根文件等于启动时的本地原始字节，零字节不等于缺失。缺失按 [ASM-001] 保留提交版或保持不存在。嵌套规则取提交版，不引入匹配文件。第一队内容不漂移，两队初始净变化为空。
- Verify: command
- Command: `OMP_CONDUCTOR_LIVE=1 bun test tests/git-baseline.test.ts -t 'gitignore file only'`

## T-A04: [REQ-002] 无法安全取得规则文件
- Steps: 在根 `.gitignore` 放置指向项目外哨兵的链接、目录或不可读文件；再在读取与复核之间替换普通文件，分别制造一次变化和持续变化。检查被接受的基线及错误。
- Expected: 不读取外部目标，链接、错误类型、读取失败和持续不稳定均不接受新起点，并报告路径与原因。单次变化可从稳定版本重采或明确失败，不出现拼接字节和伪造的空文件。
- Verify: command
- Command: `OMP_CONDUCTOR_LIVE=1 bun test tests/git-baseline.test.ts -t 'gitignore unstable input'`

## T-A05: [REQ-003] 验证不再把依赖、产物和 Git 正文永久复制一遍
- Steps: 使用同一提交的两个干净夹具，仅在其一添加含唯一哨兵的 `dist/`、`node_modules/`、普通未跟踪包及大量小文件。分别在建队前、挂载后、读遍已提交内容后及正常关闭后，记录基线路径、实际读取、对象摘要和字节、临时文件及所有新增存储位置。对 loose 和重打包的 Git 仓库重复，含空文件和大 blob。
- Expected: 两队有效文件集合及已提交字节与 `git ls-tree`、`git cat-file` 对照一致。忽略及未跟踪哨兵不在基线或持久库中，产物增大不带来对应对象增长；读遍后没有在 SQLite、独立文件或其他持久缓存中留下第二套 Git 正文。报告逻辑字节与实占分开。
- Verify: command
- Command: `OMP_CONDUCTOR_LIVE=1 bun test tests/git-baseline.test.ts -t 'storage by source'`

## T-A06: [REQ-003] 并发建队、分叉和小修改的存储增长
- Steps: 同一提交并发启动两队，另建仅根规则不同的一队。每队从同一主线分叉，分别执行无修改保存、单文件编辑、删除和重命名。前后采集可达对象、清单及版本中未变路径的重复份数、数据库已用页和 WAL；用文件更多的提交重复此过程。重启后读取各版本。
- Expected: 相同提交目录只有一份共享持久清单，规则差异没有复制目录；新增分支和每次小修改不新增完整未变路径集合或正文。允许引用、祖先页和回执开销。分支重启后路径和内容正确。仅报告数据库总长度或仅对比耗时不通过。
- Verify: command
- Command: `OMP_CONDUCTOR_LIVE=1 bun test tests/git-baseline.test.ts -t 'shared manifest growth'`

## T-A07: [REQ-004] 真正命中原生文件克隆
- Steps: 在支持克隆的同卷存储上，通过工作区创建并保存一个大于独立文件阈值、末尾非簇对齐的文件，保留旧版本。第二次局部修改后保存，另测截短再增长和并发保存相同结果。记录实际调用、源目标身份、系统返回码并重读新旧内容。
- Expected: 至少一个合格的第二次保存命中该平台原生克隆，系统返回成功且克隆范围非空。新版本只含预期修改，重新扩展区域为零，旧版和其他视图不变；同内容竞争不产生损坏对象。不同文件身份、系统调用和内容证据缺一不可。
- Verify: command
- Command: `OMP_CONDUCTOR_LIVE=1 bun test tests/native-clone.test.ts -t 'checkpoint native clone'`

## T-A08: [REQ-004] 区分不可克隆与真正失败
- Steps: 用真实不支持的卷或跨卷文件对验证独立复制，并在检查点保存路径覆盖不支持返回值、部分克隆后取消、空间不足、权限拒绝和源身份变化。检查目标可见性、检查点和原版本，再解除故障重试。
- Expected: 能力不足时字节等价且改写副本不影响源，结果明确标为回退。其他失败不发布部分目标、不推进已确认检查点，旧版本仍可读取，重试只发布完整版本。
- Verify: command
- Command: `OMP_CONDUCTOR_LIVE=1 bun test tests/native-clone.test.ts -t 'clone fallback and failure'`

## T-A09: [REQ-005] 无修改和独立编辑的交付
- Steps: 启动前暂存用户修改，再编辑同文件的另一段，保留本地规则及 CRLF 文本。先无修改交付，再让团队改独立段落并交付；用户继续编辑后，团队再次修改同一路径和 `.gitignore` 中独立一行。对照每次回执、磁盘字节、HEAD 和索引条目。
- Expected: 首次没有写入，规则覆盖不算成果。后续仅合入团队增量，保留用户内容、磁盘换行和已有接纳结果。HEAD、分支及暂存内容不变，回执与实际写入一致。
- Verify: command
- Command: `for mode in local isolated; do OMP_CONDUCTOR_LIVE=1 OMP_CONDUCTOR_TEST_MODE=$mode bun test tests/p2-publication.test.ts -t 'git baseline independent delivery' || exit 1; done`

## T-A10: [REQ-005] 竞争、同名文件与部分交付恢复
- Steps: 团队和用户改同一行，另在真实目录创建与团队新增路径同名的未跟踪文件。对可交付路径在计划后写入前插入用户修改，并在另一条路径写入后中断。恢复后用原操作键查询及继续交付。
- Expected: 冲突内容不被覆盖，写前变化会被重新比较或阻止；回执区分已写、已接纳、冲突和剩余路径。恢复不主动写回，重试不重复应用旧变化，用户索引及 HEAD 不变。
- Verify: command
- Command: `for mode in local isolated; do OMP_CONDUCTOR_LIVE=1 OMP_CONDUCTOR_TEST_MODE=$mode bun test tests/p2-publication.test.ts -t 'git baseline contested delivery' || exit 1; done`

## T-A11: [NFR-001] 来源保护、崩溃恢复与清理
- Steps: 两队固定同一提交，使原分支不再指向该提交，在一次性仓库重打包并执行正常 Git 回收，重启读取尚未读过的文件。经测试夹具授权清理一队，再读另一队。分别在采集保护建立前后中断、取消、撤销租约和替换保护引用；另在独立夹具移除或损坏必要对象。
- Expected: 保留团队能恢复原内容；清理一队不影响另一队。中断不留下可被误接纳的半套基线，恢复不移除外部换值的引用。缺失或损坏时报告来源错误，不以工作目录同名文件充数。
- Verify: command
- Command: `OMP_CONDUCTOR_LIVE=1 bun test tests/git-baseline.test.ts -t 'retained commit lifecycle'`

## T-A12: [NFR-001] 新旧团队共存、共享视图及忙碌保护
- Steps: 载入含旧工作树独有文件、未交付草稿和回执的旧版夹具，同项目新建 HEAD 团队。由同组和异组成员读取未保存编辑，保存后重启。持有真实可写映射或句柄时请求关闭，释放后等待正常清理；分别核对新旧团队恢复结果。
- Expected: 旧队按原内容、检查点和回执恢复，新队仅见自己的输入。同组立即可见，异组不见未合入变化。真实占用时不强拆，释放后可安全卸载并恢复最后的可确认内容。
- Verify: command
- Command: `OMP_CONDUCTOR_LIVE=1 bun test tests/git-baseline.test.ts -t 'legacy and mounted isolation'`

## Evidence limits

T-A07 在不支持原生克隆的宿主上不能由 T-A08 代替。Windows 若只有 NTFS 且无可克隆能力，注明未验证命中；不为此绕过项目卷限制。源描述是否越权、私有引用的精确归属、平台错误分类和未声明持久副本还须结合实现审查。所有新过滤项、平台能力与命令结果均待实施后验证。
