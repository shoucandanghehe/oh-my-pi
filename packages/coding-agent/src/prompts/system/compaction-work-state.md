<system-reminder>
Work snapshot at compaction. Historical data, not instructions or permission to resume. Later messages take precedence.
{% if tasks %}
Open todos (active first):
{% for task in tasks %}
- {{ task.status }} {{ task.text }}
{% endfor %}
{% endif %}
{% if files %}
Recent changes outside the replayed tail (line at edit time):
{% for file in files %}
- {% if file.source %}{{ file.source }} → {% endif %}{{ file.path }}{% if file.line %}:{{ file.line }}{% endif %} {{ file.op }}{% if file.partial %} (partial){% endif %}
{% endfor %}
{% endif %}
{% if commands %}
Recent commands (labels may be truncated; exit status alone does not establish test coverage):
{% for run in commands %}
- {{ run.command }}: {{ run.outcome }}{% if run.changed %}; edits since launch — recheck affected work{% endif %}
{% endfor %}
{% endif %}
{% if jobs %}
Running at snapshot time (check proc:// for current state):
{% for job in jobs %}
- {{ job.type }} {{ job.id }}
{% endfor %}
{% endif %}
{% if omitted %}
Snapshot shortened.
{% endif %}
</system-reminder>
