import { test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { directoryIdentity, git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { bindAttempt, beginNativeAttempt, closeAttempt, createPlanGroup, ensureMainBranch, logicalGroup, reserveNativeBranch, startAttempt,
  type SharedAssignment } from '../src/planning/plan.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { registerHandoff, SharedExpert } from '../src/tools/expert.ts';
import { checkpointBranch, recoverGroup } from '../src/workspace/checkpoints.ts';
import type { Workspace } from '../src/workspace/workspace.ts';

export const mounted = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1');
const lead = 'Main.HandoffLead';

export function handoffTool(session: SharedExpert) {
  type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;
  let tool: Tool;
  registerHandoff({ zod, registerTool(value: Tool) { tool = value; } } as unknown as ExtensionAPI, () => session);
  return (call: string, input: unknown, ctx: ExtensionContext, signal?: AbortSignal) =>
    Promise.resolve().then(() => tool.execute(call, tool.parameters.parse(input), signal, undefined, ctx)).then(result => result.details);
}

export function expertContext(attempt: SharedAssignment) {
  return { cwd: attempt.cwd, agent: { id: attempt.member, parentId: lead, kind: 'sub' },
    sessionManager: { getSessionId: () => attempt.sid! } } as unknown as ExtensionContext;
}

export async function withHandoffFixture(files: Record<string, string>, run: (fixture: HandoffFixture) => Promise<void>) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'conductor-handoff-')));
  const root = join(parent, 'project');
  mkdirSync(root);
  let store = openWorkspaceStore(root);
  let workspace: Workspace | undefined;
  try {
    git(root, ['init', '-qb', 'fixture']).check();
    git(root, ['config', 'core.autocrlf', 'false']).check();
    for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
    git(root, ['add', '--', ...Object.keys(files)]).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Initial']).check();
    const baseline = prepareBaseline(root);
    const gitSnapshot = () => ({ head: git(root, ['rev-parse', 'HEAD']).text(), index: readFileSync(baseline.repository.indexPath) });
    store.start('Handoff fixture');
    let lease = store.claimCoordinator('coordinator', board => { board.workspace!.coordinatorMember = lead; });
    store.setBaseline(baseline, lease);
    store.mutate(ensureMainBranch, lease);
    const open = async () => {
      workspace = await new WorkspaceOwner(store, root, lease, lead, 'Main').ensureProvider();
      return recoverGroup(store, workspace, 'main');
    };
    let main = await open();
    const start = async (name: string) => {
      const spawn = { name, parentSid: lease.session, parentMember: lead, role: 'task',
        callId: crypto.randomUUID(), spawnKey: '0' };
      const claim = store.mutate(board => {
        const branch = `${name}Branch`;
        if (!board.groups?.some(group => group.groupId === branch)) createPlanGroup(board, branch, { memberNames: [name] });
        return reserveNativeBranch(board, spawn);
      }, lease);
      const view = await recoverGroup(store, workspace!, claim.group);
      const attempt = store.mutate(board => {
        const generation = logicalGroup(board, claim.group).mountGeneration;
        const bound = beginNativeAttempt(board, spawn, { ...claim, generation });
        return bindAttempt(board, startAttempt(board, bound, view.cwd, view.rootIdentity), `expert-${claim.attemptId}`);
      }, lease);
      const ctx = expertContext(attempt);
      function connect(transport = workspace!) {
        const session = new SharedExpert(store, transport, attempt, ctx, directoryIdentity(ctx.cwd));
        const execute = handoffTool(session);
        return (key: string, input: unknown, signal?: AbortSignal) => execute(key, input, ctx, signal);
      }
      return { attempt, ctx, edit: (path: string, text: string) => writeFileSync(join(ctx.cwd, path), text),
        read: (path: string) => readFileSync(join(ctx.cwd, path), 'utf8'), connect, handoff: connect() };
    };
    await run({ root, get workspace() { return workspace!; }, get store() { return store; }, get lease() { return lease; },
      get main() { return main.cwd; }, gitSnapshot, start,
      head: group => logicalGroup(store.view(), group ?? 'main').head,
      async restart(attempt) {
        for (const { groupId, view } of store.view().groups ?? []) {
          if (view?.epoch === lease.runEpoch) await checkpointBranch(store, workspace!, lease, groupId);
        }
        if (attempt) store.mutate(board => closeAttempt(board, attempt, 'interrupt'), lease);
        const { instance } = await workspace!.status();
        await workspace!.close();
        workspace = undefined;
        store.clearProvider(lease, instance);
        store.releaseCoordinator(lease);
        store.close();
        store = openWorkspaceStore(root, lease.goalId);
        lease = store.claimCoordinator('resumed-coordinator', board => { board.workspace!.coordinatorMember = lead; });
        main = await open();
      },
    });
  } finally {
    try { await workspace?.close(); }
    finally {
      store.close();
      await rm(parent, { recursive: true, force: true, maxRetries: 4 });
    }
  }
}

interface HandoffFixture {
  root: string;
  workspace: Workspace;
  store: WorkspaceStore;
  lease: WorkspaceLease;
  main: string;
  gitSnapshot(): { head: string; index: Buffer };
  start(name: string): Promise<{
    attempt: SharedAssignment;
    ctx: ExtensionContext;
    edit(path: string, text: string): void;
    read(path: string): string;
    connect(transport?: Workspace): (key: string, input: unknown, signal?: AbortSignal) => Promise<unknown>;
    handoff(key: string, input: unknown, signal?: AbortSignal): Promise<unknown>;
  }>;
  head(group?: string): string;
  restart(attempt?: SharedAssignment): Promise<void>;
}
