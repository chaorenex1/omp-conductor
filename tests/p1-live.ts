// Native checkout proof: OMP_CONDUCTOR_LIVE=1 bun tests/p1-live.ts [evidence-root]
import { resolve } from 'node:path';
import { live } from './live.ts';

if (import.meta.main) await live(['named-multiteam-restart-cleanup', 'late-writer-cancellation'], process.argv[2] && resolve(process.argv[2]));
