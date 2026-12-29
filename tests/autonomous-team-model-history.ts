import { strict as assert } from 'node:assert';
import { json, type Json } from './p0-driver.ts';
import { wireText, type WireMessage } from './autonomous-team-evidence.ts';

export type ModelAction = {
  callId: string; occurrence: number; index: number; name: string; args?: Json; output?: string; receipt?: Json;
  issuedAt?: number; assistantText: string; toolError?: string; succeeded: boolean;
};
export type IssuedTool = { id?: string; name: string; arguments: string; order: number };
export interface ModelToolRequest {
  observed: ModelAction[];
  recordIssued(calls: readonly IssuedTool[]): void;
}
type Pending = { id: string; occurrence: number; index: number; name: string; arguments?: string; assistantText: string };
type Issue = { name: string; args: Json; order: number };
const structuredTools = { board: true, board_query: true, team_todo: true, team_broadcast: true, group: true, project: true, ticket: true,
  handoff: true, supervise: true };
const failureStates = { blocked: true, aborted: true, aborted_partial: true, failed: true, error: true, recovery_required: true, refused: true };
const occurrenceKey = (id: string, occurrence: number) => JSON.stringify([id, occurrence]);

// One transcript per actual actor. An ID only identifies a call occurrence in
// that transcript; the same ID can name a later call or another actor's call.
export class ModelToolHistory {
  readonly #prefix: string[] = [];
  readonly #issues = new Map<string, Issue[]>();
  readonly #reported = new Set<number>();
  readonly #actions: ModelAction[] = [];

  get actions(): readonly ModelAction[] { return this.#actions; }

  begin(messages: readonly WireMessage[]): ModelToolRequest {
    const counts = new Map<string, number>();
    const pending = new Map<string, Pending>();
    const collisions = new Map<string, number>();
    const resolved: { call: Pending; result: WireMessage }[] = [];
    let index = 0;
    for (const message of messages) {
      if (message.role === 'assistant') {
        for (const entry of message.tool_calls ?? []) {
          const id = entry.id;
          if (!id) continue;
          const name = entry.function?.name ?? '';
          const args = entry.function?.arguments;
          const signature = JSON.stringify([id, name, args]);
          if (index < this.#prefix.length) {
            assert.equal(signature, this.#prefix[index], 'Tool history changed; cannot prove the original call occurrence');
          } else this.#prefix.push(signature);
          const occurrence = counts.get(id) ?? 0;
          counts.set(id, occurrence + 1);
          const collided = collisions.get(id);
          if (collided !== undefined) collisions.set(id, collided + 1);
          else if (pending.delete(id)) collisions.set(id, 2);
          else pending.set(id, { id, occurrence, index, name, arguments: args, assistantText: wireText(message) });
          index++;
        }
      } else if (message.role === 'tool' && message.tool_call_id) {
        const id = message.tool_call_id;
        const collided = collisions.get(id);
        if (collided !== undefined) {
          if (collided === 1) collisions.delete(id);
          else collisions.set(id, collided - 1);
          continue; // No unique call-to-result association exists for simultaneously pending duplicates.
        }
        const call = pending.get(id);
        pending.delete(id);
        if (call?.name && !this.#reported.has(call.index)) resolved.push({ call, result: message });
      }
    }
    assert.equal(index, this.#prefix.length, 'Tool history was truncated; cannot prove the original call occurrence');
    const observed: ModelAction[] = [];
    for (const { call, result } of resolved) {
      this.#reported.add(call.index);
      let args: Json | undefined;
      let receipt: Json | undefined;
      let output: string | undefined;
      let toolError: string | undefined;
      let succeeded = false;
      try {
        args = json(call.arguments!);
        const wrapped = json(wireText(result));
        if (typeof wrapped.error === 'string') toolError = wrapped.error;
        else if (!Object.hasOwn(wrapped, 'error') && typeof wrapped.output === 'string') {
          output = wrapped.output;
          if (Object.hasOwn(structuredTools, call.name)) {
            receipt = json(output.split('\n{"conductorCollaboration":')[0]!);
          }
          succeeded = call.name === 'handoff'
            ? receipt?.state === 'succeeded' && typeof receipt.attemptId === 'string' && typeof receipt.opKey === 'string'
            : !receipt || !Object.hasOwn(failureStates, String(receipt.state));
        }
      } catch { /* A malformed pair is evidence of an observation, never a success. */ }
      const issuedAt = args && this.#issues.get(occurrenceKey(call.id, call.occurrence))?.find(issue =>
        issue.name === call.name && Bun.deepEquals(issue.args, args))?.order;
      observed.push({ callId: call.id, occurrence: call.occurrence, index: call.index, name: call.name, args, output, receipt,
        assistantText: call.assistantText, succeeded, issuedAt, toolError });
    }
    this.#actions.push(...observed);
    return { observed, recordIssued: (calls: readonly IssuedTool[]) => {
      for (const call of calls) {
        if (!call.id) continue;
        const occurrence = counts.get(call.id) ?? 0;
        counts.set(call.id, occurrence + 1);
        let args: Json;
        try { args = json(call.arguments); } catch { continue; }
        const key = occurrenceKey(call.id, occurrence);
        let issues = this.#issues.get(key);
        if (!issues) this.#issues.set(key, issues = []);
        if (!issues.some(issue => issue.name === call.name && Bun.deepEquals(issue.args, args))) {
          issues.push({ name: call.name, args, order: call.order });
        }
      }
    } };
  }
}
