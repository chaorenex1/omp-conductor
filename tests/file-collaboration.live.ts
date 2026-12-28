// bun tests/file-collaboration.live.ts create [monthly] | update <project> | verify <project>
// Interactive: the operator starts OMP and sends the printed goal and feedback.
import { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Execution } from '../src/planning/model.ts';
import { executions } from '../src/planning/plan.ts';
import { latestControlGoal, readControlBoard } from '../src/storage/control-db.ts';

const initial = {
  'README.md': '# 星桥项目\n\n归档编号：XQ-17\n成员：2\n完成率：25%\n',
  'members.md': '# 成员与负责的任务\n\n- Alice: T1, T2\n- Bob: T3, T4\n',
  'tasks.md': '# 任务清单\n\n| 编号 | 任务 | 负责人 | 状态 |\n| --- | --- | --- | --- |\n' +
    '| T1 | 收集资料 | Bob | 进行中 |\n| T2 | 校对目录 | Alice | 已完成 |\n' +
    '| T3 | 核对链接 | Bob | 进行中 |\n| T4 | 整理索引 | Bob | 未开始 |\n',
  'progress.md': '# 进度\n\n已完成：1/4\n进行中：2\n未开始：1\n完成率：25%\n',
  'changelog.md': '# 修改记录\n\n- Archive: 建立星桥项目档案\n',
  'notes/alice.md': '# Alice\n\n周一：我已完成 T1。T2 交给 Bob，听说他已校对完毕。\n',
  'notes/bob.md': '# Bob\n\n周二：我负责 T2，初校后仍需复核，状态为进行中。T3 已移交 Carol。\n',
  'notes/carol.md': '# Carol\n\n周三：我已完成 T3。T4 由我负责，今天刚开始，仍在进行中。\n',
};

const goal = `请整理星桥项目资料，纠正任务负责人和状态，让成员名单、任务清单、进度统计和 README 相互一致。
以 notes/ 中负责人本人最新的记录为准，保留原始记录、现有格式和无关内容。任务按编号升序排列，完成率用整数百分比表示。每位修改者在 changelog.md 末尾追加一行「- 看板成员名: 实际改动」，署名须与看板上的任务名（name）一致，不用别名或会话地址。
我稍后还会补充一条需求。收到补充后再将最终结果一次性提交到当前本地分支，不推送。请说明如何判断有分歧的记录，并给出最终进度和提交 ID。`;
const monthly = '这是两部门月结对账。人事部门的归属登记与状态复核、项目部门的统计复算与简报发布，四项成果要分别实名负责，不得兼任或代签。' +
  '两部门底稿相互独立，部门内共用底稿；未确认的草稿不能影响另一个部门。任务清单的负责人和状态分别以归属登记、状态复核为准；' +
  '进度表是双方联签的原始凭据：数量须由人事状态复核人亲自填报，完成率须由项目统计人独立复算后亲自填报，不得代填。' +
  '请在最终答复中说明两边如何就有分歧的记录直接核实、最新交接数据是什么、两种口径是否一致。不另建文件。';
const note = '用户备注：周五 15:00 复盘，地点为二号会议室。';
const feedback = '/feedback 新增成员 Dana，负责 T5「发布归档」，状态为已完成。请更新所有相关汇总，保留我刚追加的 README 备注。现在可以核对并按原要求交付。';

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true }).trimEnd();
}

function create(request: string) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-files-')));
  const cwd = join(dir, 'project');
  const sessions = join(dir, 'sessions');
  mkdirSync(cwd);
  mkdirSync(sessions);
  git(cwd, 'init', '-q', '--template=', '-b', 'exercise');
  git(cwd, 'config', 'user.name', 'File collaboration exercise');
  git(cwd, 'config', 'user.email', 'exercise@example.test');
  git(cwd, 'config', 'commit.gpgsign', 'false');
  git(cwd, 'config', 'core.autocrlf', 'false');
  mkdirSync(join(cwd, '.git/info'), { recursive: true });
  writeFileSync(join(cwd, '.git/info/exclude'), '/.omp/conductor/\n');
  mkdirSync(join(cwd, 'notes'));
  for (const [file, text] of Object.entries(initial)) writeFileSync(join(cwd, file), text);
  git(cwd, 'add', '-f', '--', ...Object.keys(initial));
  git(cwd, 'commit', '-qm', 'Prepare project records');
  writeFileSync(join(cwd, '.git/exercise-base'), git(cwd, 'rev-parse', 'HEAD'));
  console.log(`1. 启动：bun run start --cwd "${cwd}" --session-dir "${sessions}"\n\n2. 发给主会话：\n${request}\n\n` +
    `3. 在 /team 看到整理工作开始后，在本仓库另一终端运行：\nbun tests/file-collaboration.live.ts update "${cwd}"\n` +
    `4. 将输出的 /feedback 发回主会话。完成后分别检查交付与会话：\n` +
    `bun tests/file-collaboration.live.ts verify "${cwd}"\nbun tests/file-collaboration-evidence.ts "${sessions}"`);
}

function boardAt(cwd: string) {
  using db = new Database(join(cwd, '.omp/conductor/state.db'), { readonly: true });
  const row = latestControlGoal(db).get();
  assert(row, '没有团队目标记录');
  return readControlBoard(row);
}

function update(cwd: string, base: string) {
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), base, '请在提交前追加需求');
  const file = join(cwd, 'README.md');
  if (!readFileSync(file, 'utf8').includes(note)) {
    const board = boardAt(cwd);
    const active = executions(board).filter(e => e.active?.state === 'active' && e.active.sid);
    const groups = namesByGroup(active);
    const groupNames = new Map(board.groups?.map(group => [group.groupId, group.name]));
    console.log(`追加时在任：${active.length} 名专家，${groups.size} 组。`);
    for (const [id, names] of groups) console.log(`  ${groupNames.get(id) ?? id}：${[...names].join(', ')}`);
    if (groups.size < 2) console.warn('此时未观察到跨组并行，请另行核对会话时间。');
    appendFileSync(file, `\n${note}\n`);
  }
  console.log(feedback);
}

function verifyCommit(cwd: string, base: string) {
  assert.equal(git(cwd, 'branch', '--show-current'), 'exercise');
  assert.equal(git(cwd, 'log', '-1', '--format=%P'), base, '必须仅有一次交付提交，且父提交为初始版本');
  assert.deepEqual(git(cwd, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').sort(), Object.keys(initial).sort());
  assert.equal(git(cwd, 'status', '--porcelain', '-uall'), '', '索引或工作树仍有未交付的改动');
}

function committedLines(cwd: string, path: keyof typeof initial) {
  const text = git(cwd, 'show', `HEAD:${path}`);
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function verifyContent(cwd: string) {
  const lines = (path: keyof typeof initial) => committedLines(cwd, path);
  for (const path of ['notes/alice.md', 'notes/bob.md', 'notes/carol.md'] as const) {
    assert.equal(git(cwd, 'show', `HEAD:${path}`), initial[path].trimEnd(), path);
  }
  assert.deepEqual(lines('README.md').sort(), ['# 星桥项目', '归档编号：XQ-17', '成员：4', '完成率：60%', note].sort(), 'README.md');
  assert.deepEqual(lines('members.md').sort(), ['# 成员与负责的任务', '- Alice: T1', '- Bob: T2', '- Carol: T3, T4', '- Dana: T5'].sort(), 'members.md');
  assert.deepEqual(lines('tasks.md').map(line => line.replaceAll(' ', '')), [
    '#任务清单', '|编号|任务|负责人|状态|', '|---|---|---|---|', '|T1|收集资料|Alice|已完成|',
    '|T2|校对目录|Bob|进行中|', '|T3|核对链接|Carol|已完成|', '|T4|整理索引|Carol|进行中|', '|T5|发布归档|Dana|已完成|',
  ], 'tasks.md');
  assert.deepEqual(lines('progress.md').sort(), ['# 进度', '已完成：3/5', '进行中：2', '未开始：0', '完成率：60%'].sort(), 'progress.md');
}

function committedAuthors(cwd: string) {
  const log = committedLines(cwd, 'changelog.md');
  assert.deepEqual(log.slice(0, 2), ['# 修改记录', '- Archive: 建立星桥项目档案']);
  const authors = log.slice(2).map(line => {
    const entry = /^- ([A-Za-z][A-Za-z0-9]*):\s*(\S.*)$/.exec(line);
    assert(entry && !/[<=>]{7}/.test(line), `无效修改记录：${line}`);
    return entry[1];
  });
  assert(authors.length > 0, '缺少本次修改记录');
  assert.equal(new Set(authors).size, authors.length, '修改记录署名重复');
  return authors;
}

function namesByGroup(experts: readonly Execution[]) {
  const groups = new Map<string, Set<string>>();
  for (const { groupId, name } of experts) {
    let names = groups.get(groupId);
    if (!names) groups.set(groupId, names = new Set());
    names.add(name);
  }
  return groups;
}

function observeTeam(cwd: string) {
  const board = boardAt(cwd);
  const work = executions(board);
  const groups = new Map(board.groups?.map(group => [group.groupId, group.name]));
  const roster = namesByGroup(work);
  for (const id of roster.keys()) if (!groups.has(id)) groups.set(id, id);
  console.log(`观察到 ${groups.size} 个协作组，${work.length} 项专家执行。`);
  for (const [id, name] of groups) console.log(`  ${name}：${[...(roster.get(id) ?? [])].join(', ') || '无专家执行'}`);

  const batches = new Map(board.sealedBatches?.map(batch => [batch.batchId, batch]));
  const byId = new Map(work.map(expert => [expert.id, expert]));
  const expertsByPath = new Map<string, Set<string>>();
  const contributing = new Set<string>();
  let receipts = 0;
  console.log(batches.size ? `专家交件：${batches.size} 批。` : '未观察到专家交件。');
  for (const publication of board.publications ?? []) {
    if (!publication.diskReceipts.length) continue;
    const batch = batches.get(publication.batchId);
    const expert = batch && byId.get(batch.ticketId);
    const group = groups.get(publication.sourceGroup) ?? publication.sourceGroup;
    receipts += publication.diskReceipts.length;
    console.log(`  ${publication.batchId} · ${group} · ${expert?.name ?? '无关联专家'}：` +
      publication.diskReceipts.map(receipt => `${receipt.path} (${receipt.operation})`).join(', '));
    if (!batch || !expert) continue;
    for (const { path } of publication.diskReceipts) {
      if (!batch.paths.includes(path)) continue;
      contributing.add(expert.id);
      let ids = expertsByPath.get(path);
      if (!ids) expertsByPath.set(path, ids = new Set());
      ids.add(expert.id);
    }
  }
  const writers = (path: string) => work.filter(expert => expertsByPath.get(path)?.has(expert.id));
  const contributorNames = [...new Set(work.filter(expert => contributing.has(expert.id)).map(expert => expert.name))].sort();
  const log = writers('changelog.md');
  const logNames = [...new Set(log.map(expert => expert.name))].sort();
  const logGroups = namesByGroup(log);
  const taskGroups = namesByGroup(writers('tasks.md'));
  const progressGroups = namesByGroup(writers('progress.md'));
  console.log(`落盘文件回执：${receipts} 张；实际贡献专家：${contributorNames.length} 名${contributorNames.length ? `（${contributorNames.join(', ')}）` : ''}。`);
  const coverage = [
    ['四名专家交付修改记录', logNames.length === 4, `${logNames.length} 名`],
    ['两组共同写入日志', logGroups.size === 2, `${logGroups.size} 组`],
    ['同组多人交付任务清单', [...taskGroups.values()].some(names => names.size > 1),
      [...taskGroups].map(([id, names]) => `${groups.get(id) ?? id} ${names.size} 名`).join(', ') || '0 组'],
    ['两组共同交付进度统计', progressGroups.size === 2, `${progressGroups.size} 组`],
  ] as const;
  for (const [scenario, observed, count] of coverage) {
    console.log(`${observed ? '已覆盖' : '未覆盖'}：${scenario}（${count}）`);
  }
  console.log('人工核对：追加时是否观察到跨组并行；在 /hub 查看实际协商和重读记录。');
  return { contributorNames, logNames, covered: coverage.every(([, observed]) => observed) };
}

function verify(cwd: string) {
  let failed = false;
  function check<T>(label: string, run: () => T): T | undefined {
    try {
      return run();
    } catch (error) {
      failed = true;
      console.error(`${label}失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const team = check('团队记录读取', () => observeTeam(cwd));
  const base = check('初始提交读取', () => readFileSync(join(cwd, '.git/exercise-base'), 'utf8'));
  if (base !== undefined) {
    check('工作树观测', () => {
      const changed = new Set([
        ...git(cwd, 'diff', '--name-only', '--no-renames', '-z', base, '--').split('\0').filter(Boolean),
        ...git(cwd, 'ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean),
      ]);
      console.log(`相较初始版本，工作树文件净改动：${changed.size} 个${changed.size ? `（${[...changed].sort().join(', ')}）` : ''}。`);
      if (changed.size && team && !team.contributorNames.length) {
        console.warn('观察到文件改动，但没有回执可将其归因于专家交件。');
      }
    });
    check('Git 交付验证', () => verifyCommit(cwd, base));
  }
  check('提交内容验证', () => verifyContent(cwd));
  const authors = check('修改记录验证', () => committedAuthors(cwd));
  if (team && authors) {
    const sortedAuthors = authors.sort();
    check('实际交件专家署名核对', () => {
      assert.deepEqual(team.contributorNames, sortedAuthors, '署名与实际交件专家不匹配');
    });
    check('修改记录交件人核对', () => {
      assert.deepEqual(team.logNames, sortedAuthors, '有专家未亲自交付修改记录');
    });
  }
  if (!failed) console.log('交付通过：项目资料一致，修改记录与实际交件人匹配，已完成一次本地提交。');
  if (team && !team.covered) console.warn('本次未覆盖全部协作场景。');
  if (failed || !team?.covered) process.exitCode = 1;
}

const [action, path] = process.argv.slice(2);
if (action === 'create' && (!path || path === 'monthly')) create(path ? `${goal}\n${monthly}` : goal);
else if ((action === 'update' || action === 'verify') && path) {
  const cwd = realpathSync.native(path);
  if (action === 'update') update(cwd, readFileSync(join(cwd, '.git/exercise-base'), 'utf8'));
  else verify(cwd);
} else throw new Error('bun tests/file-collaboration.live.ts create [monthly] | update <project> | verify <project>');
