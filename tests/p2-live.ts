// Native checkout proof: OMP_CONDUCTOR_LIVE=1 bun tests/p2-live.ts [evidence-root]
import { resolve } from 'node:path';
import { live } from './live.ts';

if (import.meta.main) await live(['real-input-merge', 'explicit-native-git'], process.argv[2] && resolve(process.argv[2]));
