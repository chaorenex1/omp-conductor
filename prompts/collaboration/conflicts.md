## Resolve the affected content

A file submission compares saved branch changes and their common input with the latest mainline. Disjoint changes can merge. A conflicting push leaves the mainline unchanged. Start with `push.conflicts` in the handoff result or `board_query({action:"conflicts",groupId})` for the affected branch. To check a specific submission later, use `board_query({action:"receipt",attemptId,key})` with its original handoff key. Read `receipt.result.push` for the outcome and any conflicting paths, ranges and versions.

Resolve the affected content with the relevant peers. Preserve both results if intent is unclear and bring unresolved trade-offs to the coordinator. Submit the corrected branch with a new operation key; replaying the old key cannot publish corrections.
