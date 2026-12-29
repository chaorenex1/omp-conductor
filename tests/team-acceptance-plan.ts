export const modelVariants = ['mixed', 'report-only', 'forbidden', 'revoked', 'quotation', 'drift', 'new-prohibition', 'commit-failure', 'no-change', 'no-init',
  'no-native-tool', 'required-check-failure'] as const;
const realModel = [...modelVariants.map(variant => `model-${variant}`), 'model-native-irc'];
const fixedGroups = {
  '§10.1 historical originals': ['team-original'],
  '§10.2 new team coding': ['three-person-integration'],
  '§10.3 intervention and recovery': ['goal-redirection-reopen', 'cancel-native-preparation', 'cancel-last-native-waiter',
    'cancel-exit-redispatch-reused-id'],
  '§17 live capture and recovery': ['team-observer-pipe-gap', 'team-pinned-sqlite-reader'],
  '§18 live collaboration and conflict': ['same-line-ranges', 'irc-resolves-after-reread', 'irc-agreement-is-not-a-merge',
    'unlisted-move-and-generated', 'cross-group-overlap', 'external-overlap'],
  '§19 Git and exit': ['unapproved-first-init', 'native-git-verify-on-reopen', 'native-handoff-interrupt-after-landing',
    'native-handoff-interrupt-before-witness', 'native-git-interrupt-before-result', 'drain-and-pause', 'drain-and-stop', 'team-late-writable-handle'],
};
export const teamAcceptanceGroups = { ...fixedGroups, '§19 real-model decisions': realModel };
export const teamAcceptanceCases = [
  ...Object.values(fixedGroups).flat().map(id => ({ id, source: 'fixed-input' as const })),
  ...realModel.map(id => ({ id, source: 'real-model' as const })),
];