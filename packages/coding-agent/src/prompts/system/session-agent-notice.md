<system-notice id="session-agents">
User-tagged model agents changed. `task`, eval `agent()` and `workpool()` accept each `m<N>` as an `agent` pinned to the tagged model. These agents form a reusable pool on this branch. A tag sets no quota: choose the number and split of tasks by the work unless the user specifies them. Only changes are listed.
{% if added %}
Now available:
{% for item in added %}
- `{{ item.name }}`: {{ item.description }}
{% endfor %}
{% endif %}
{% if removed %}
No longer available; calls fail:
{% for item in removed %}
- `{{ item }}`
{% endfor %}
{% endif %}
</system-notice>
