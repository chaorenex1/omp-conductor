// The launcher preload and trusted extension can use different module loaders
// in the same VM. Workers receive the launch snapshot on their authorized route.
const key = Symbol.for('omp-conductor.submission-checks');
type Registry = { current?: Record<string, unknown> };
const host = globalThis as typeof globalThis & { [key]?: Registry };
export const checkRegistry: Registry = host[key] ??= {};
