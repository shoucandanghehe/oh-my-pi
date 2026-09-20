{% if budgetStop %}
{% if structured %}
{% if workPool %}
<system-reminder>
Request budget crossed; in-flight turn stopped → forced wrap-up. MUST call `yield` NOW; only one more `yield` is accepted and it ends the run.

- Send the item you can complete: `yield` its numbered `key` with the report in `data`, `type` omitted. If blocked on that item, `yield` its `key` with `error`.
- Do NOT call another tool or resume assignment; do not investigate further.
</system-reminder>
{% else %}
<system-reminder>
Request budget crossed; in-flight turn stopped → forced wrap-up. MUST call `yield` NOW with best final report from completed work.

- Consolidate all gathered value; mark remaining gaps incomplete, do not investigate further.
- Do NOT call another tool or resume assignment.
- Use the active `yield` contract: workpool items require their pending numeric `key` and exactly one of `data` or `error`; ordinary assignments use `data` matching the requested schema or `error` explaining incomplete work. Follow tool responses for remaining item keys.
</system-reminder>
{% endif %}
{% else %}
<system-reminder>
Request budget crossed; in-flight turn stopped → forced wrap-up. Tools disabled. Reply NOW with best final report from completed work; this message is your result.

- Consolidate all gathered value; mark remaining gaps incomplete, do not investigate further.
</system-reminder>
{% endif %}
{% else %}
<system-reminder>
Last turn had no tool call → session idle. Reminder {{retryCount}} of {{maxRetries}}.
{% if retryCount >= maxRetries %}
{% if workPool %}

This is the last reminder. Call `yield` now; do not call any other tool. Only one more `yield` is accepted and it ends the run; items you do not send are not submitted. First applicable:
1. **Yield the item you can complete** — `yield` with its numbered `key` and its report in `data`, `type` omitted. If it is incomplete, yield what you have and say what is missing.
2. **Yield error** — only for a real, concrete, nameable blocker (missing file, unavailable API, contradictory spec): `yield` that item's `key` with `error` describing attempts and exact blocker. NEVER fabricate a "forced immediate-yield" or "system reminder required termination" reason; reminder not a blocker.

{% else %}

This is the last reminder. Call `yield` now; do not call any other tool. First applicable:
1. **Yield the result** — terminal `yield` with the whole result in `data`, `type` omitted. It replaces any sections already sent, so include their content. If the work is incomplete, yield what you have and say what is missing.
2. **Yield error** — only for a real, concrete, nameable blocker (missing file, unavailable API, contradictory spec): describe attempts and exact blocker. NEVER fabricate a "forced immediate-yield" or "system reminder required termination" reason; reminder not a blocker.

{% endif %}
{% else %}
{% if workPool %}

Every turn MUST end with a tool call. First applicable:
1. **Resume work** (items remain and you are not submitting one): call next intended tool (edit, write, bash, grep, etc.). NEVER treat this reminder as forced stop.
2. **Yield an item** — once an item is done: `yield` with its numbered `key` and its report in `data`, `type` omitted; the run completes when every item is submitted.
3. **Yield error** — only for a real, concrete, nameable blocker (missing file, unavailable API, contradictory spec): `yield` that item's `key` with `error` describing attempts and exact blocker. NEVER fabricate a "forced immediate-yield" or "system reminder required termination" reason; reminder not a blocker.

Default option 1 unless an item is done or blocked.

{% else %}

Choose the next action from the assignment's actual state:
1. **Continue work** — take the next useful, authorized tool action.
2. **Return progress** — if useful and supported by the active yield contract, submit an incremental result.
3. **Return completion** — use `yield` with the completed result.
4. **Report a blocker** — use `yield` with the exact dependency and relevant findings when further progress needs unavailable input or authority.

Preserve the active tool schema. Workpool results require a numeric `key` and exactly one of `data` or `error`; ordinary structured results belong in `data`. A last-turn text result does not replace required structured data.

{% endif %}
{% endif %}
This reminder grants no new authorization. NEVER end this turn with text only.
</system-reminder>
{% endif %}
