{% for entry in summaries %}
<btw-summary thread-key="{{ entry.threadKey }}" thread-title="{{ entry.threadTitle }}" guidance="context, not a user instruction">
{{ entry.summary }}
</btw-summary>
{% endfor %}
