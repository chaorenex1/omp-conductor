For an overview, use `board({})` instead. Omit unused fields. Look up a receipt with `board_query({action:"receipt",attemptId,key})` using the original attempt and operation key.

Read a collaboration page with `view` (changes, diff, inputs or disputes), optional `groupId` and `limit` (at most 50). Use `nextCursor` as `cursor` for the next page. Reading does not acknowledge notices.

{{detailInstructions}}
