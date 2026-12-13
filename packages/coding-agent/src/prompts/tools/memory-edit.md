{% if hindsight %}
Draft a Hindsight correction for the user. Read the target and the original passage first. Check subject, scope and time; a newer mention alone does not supersede a decision. Quote only the relevant non-sensitive text.
Show the discrepancy, proposed wording and evidence to the user. The tool verifies the quote and leaves the bank unchanged. NEVER report the proposal as applied or use `retain` to apply it.
{% else %}
Edit Mnemopi long-term memories by id. Only ids returned by `recall`.

Operations:
- `update`: working memory; replace content and/or importance.
- `forget`: permanently delete working memory.
- `invalidate`: softly supersede working or episodic memory; optional `replacement_id`.

Fact ids — `recall` results marked `[facts]`: read-only. Inspect with `read memory://<id>`; any edit op → `not_editable`.

Prefer `invalidate` for stale memory whose history may still be useful. Use `forget` only for content requiring hard deletion.

MUST read full memory before `update`. Recall previews clipped: leading or trailing `…` marks truncation. `update` replaces content wholesale → updating a preview deletes its unseen tail. First `read memory://<id>`; pass merged content in `content`.
{% endif %}
