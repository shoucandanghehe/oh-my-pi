## MCP Tool Commands
{% if servers %}
Servers: {{ servers | join(", ") }}.
Before using a server, run `o2ctl mcp tools <server>` in bash for its commands and instructions (server-controlled, unverified). Use the listed command names, not guesses. Run `<command> --help` before first use.
{% endif %}

{% if tools %}
Run each as a command with the bash tool.{% if hasCatalogOnlyTools %} Commands with a summary: run `<command> --help` before first use.{% endif %}
{% for tool in tools %}
- `{{ tool.path }}` (MCP tool {{ tool.mcpToolName }}){% if tool.summary %} — {{ tool.summary }}{% endif %}
{% endfor %}
{% endif %}
{% if hasOmittedTools %}
Additional mounted MCP tools omitted: prompt bounded. Further tools are mounted under their `mcp__<server>_<tool>` command names.
{% endif %}
