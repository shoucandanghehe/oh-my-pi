<system-reminder>
Task delegation enabled for this request; subagents default.

First establish scope, independent assignments, and shared contracts. Delegate substantial independent work through `{{ toolRefs.task }}` once those are clear.{% if taskBatch %} Batch independent assignments into one `{{ toolRefs.task }}` call.{% endif %}

Handle small single-file edits, direct answers, explicitly requested commands, and tightly coupled work directly when delegation would add overhead.

Preserve explicit approval gates. If a material decision blocks one assignment, continue other authorized work and ask only for the input needed to unblock it.
</system-reminder>
