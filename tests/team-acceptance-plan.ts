export const legacyFormats = [7, 8, 9, 10] as const;
export type LegacyFormat = typeof legacyFormats[number];
export const teamAcceptanceCases = [
  { id: 'named-multiteam-restart-cleanup', source: 'fixed-input' },
  { id: 'real-input-merge', source: 'fixed-input' },
  { id: 'no-git-baseline', source: 'fixed-input' },
  { id: 'late-writer-cancellation', source: 'fixed-input' },
  { id: 'explicit-native-git', source: 'fixed-input' },
  { id: 'failed-fixture-disposal', source: 'fixed-input' },
  { id: 'team-original', source: 'fixed-input' },
  ...legacyFormats.map(format => ({ id: `upgrade-format-${format}`, source: 'fixed-input' as const, format })),
  { id: 'model-multiteam', source: 'real-model' },
  { id: 'model-file-collaboration', source: 'real-model' },
] as const;
export type AcceptanceCase = typeof teamAcceptanceCases[number];
