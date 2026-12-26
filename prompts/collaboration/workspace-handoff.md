For a blocker use `handoff({outcome:"blocked",summary,evidence})` with an array of available evidence, empty if none.

Check the returned state. Repeating the same `opKey` and payload retrieves the historical result; it does not retry or prove current disk state. Inspect it with `board_query({action:"receipt",attemptId,key})`. After a successful terminal handoff, report the result and stop.
