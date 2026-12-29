// Run only with OMP_CONDUCTOR_LIVE=1 and an explicitly configured loopback model.
// For installed/archive evidence use team-acceptance.ts --source model --cases model-file-collaboration.
import { resolve } from 'node:path';
import { live } from './live.ts';

if (import.meta.main) await live(['model-file-collaboration'], process.argv[2] && resolve(process.argv[2]));
