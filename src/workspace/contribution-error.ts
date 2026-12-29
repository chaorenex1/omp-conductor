export class ContributionError extends Error {
  constructor(readonly code: string, message: string, readonly evidence?: unknown) { super(`${code}: ${message}`); }
}
