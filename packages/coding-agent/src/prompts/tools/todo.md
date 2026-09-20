Pair `todo` with independent work when convenient. Mark a task `done` once its outcome is known, after any checks it depends on. A final `done` can stand alone.
Params: `op` plus `list`, `items`, `task`, `phase` only (no `tasks` field). Examples:
- `{"op":"init","list":[{"phase":"Investigate","items":["Read config","Reproduce bug"]},{"phase":"Fix","items":["Patch parser"]}]}`
- `{"op":"init","items":["Read config","Patch parser"]}`
- `{"op":"done","task":"Read config"}`
`task` is a task's verbatim text string (or array of them), NEVER a list index (1) or generated ID (task-1). Unique, stable task/phase names; lost text: view, NEVER guess.
`append` requires `items`; omitted `phase` uses the in-progress task's phase, else the first pending task's phase, else the last phase, else a new `Tasks` phase. Supply `phase` to target another phase.
Track when requested or useful for scope, dependencies or handoffs. When tracking, preserve each user deliverable and update the list when the user changes direction.
After successful mutation: no active means earliest pending starts (phase order); multiple active means only earliest stays. Done out of order may rewind pointer but NEVER reopen completed.
