import { parentPort, workerData } from 'node:worker_threads';
import { serveGitBatch, type GitBatchCommand } from './content-object-git-batch.ts';

const { command, shared } = workerData as { command: GitBatchCommand; shared: SharedArrayBuffer };
const abort = new AbortController();
parentPort!.once('message', () => abort.abort());
try { await serveGitBatch(command, shared, abort.signal); }
finally { parentPort!.close(); }
