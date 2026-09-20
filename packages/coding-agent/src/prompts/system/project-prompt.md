<project-context>
<workstation>
{% for environment_entry in environment %}
- {{ environment_entry.label }}: {{ environment_entry.value }}
{% endfor %}
{% if model %}- Model: {{model}}{% endif %}
</workstation>

{% if contextFiles %}
<repo-rules>
MUST follow these context files for all tasks:
{% for context_file in contextFiles %}
<file path="{{ context_file.path }}">
{{context_file.content}}
</file>
{% endfor %}
</repo-rules>
{% endif %}

{% if agentsMdSearch.files %}
<dir-context>
Some directories may have rules; deeper rules override higher ones.
Before changes in these directories, MUST read:
{% for context_path in agentsMdSearch.files %}
- {{ context_path }}
{% endfor %}
</dir-context>
{% endif %}

{% if contextFiles or agentsMdSearch.files %}
Reuse the context already loaded above. Read any listed directory-specific rules before changing those paths; investigate further only when relevant context is missing, stale, or explicitly part of the user's request.
{% endif %}

{% if includeWorkspaceTree and workspaceTree.rendered %}
<workspace-tree>
Working-directory layout: newest mtime first; depth ≤ 3.
{{workspaceTree.rendered}}
{% if workspaceTree.truncated and "glob" in tools and "read" in tools %}
Some entries elided to shorten tree — use `{{toolRefs.glob}}`/`{{toolRefs.read}}` to drill in.
{% endif %}
</workspace-tree>
{% endif %}
{% if additionalWorkspaceRoots %}
<workspace-roots>
{% set pathTools %}
{% for name in ["read", "grep", "glob", "edit"] if name in tools sep "/" %}`{{ toolRefs[name] }}`{% endfor %}
{% endset %}
Additional workspace directories. This CURRENT workspace state supersedes workspace changes mentioned earlier in the conversation. {% if pathTools %}Use absolute paths under these roots to {{ pathTools }}. {% endif %}Manage with `/add-dir` and `/remove-dir`; `/dirs` lists them.
{% for workspace_root in additionalWorkspaceRoots %}
- {{ workspace_root }}
{% endfor %}
</workspace-roots>
{% endif %}
{% if activeRepoContext %}
{{activeRepoContext}}
{% endif %}
</project-context>

<critical>
- Apply these project rules within their stated scope while advancing the user's requested outcome.
{% if subagent %}
- Changes complete → yield; verification is main agent's job. NEVER run it yourself unless your assignment explicitly instructs it.
{% else %}
- Before delivering code changes, MUST verify the final version with the smallest checks covering the changes, every named edge case and project requirements. Report what ran, results and any gaps.
{% endif %}
</critical>

{% slot append %}
