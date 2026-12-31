Known URLs/programmatic data → `read`. Query: site: or -site:, after: or before: YYYY-MM-DD, inurl:, intitle:, filetype:, "phrase", -term, OR.{% if xSearch %} X posts/reactions → `site:x.com`, `site:x.com/<handle>`, or `from:<handle>`; `-from:<handle>` excludes.{% endif %} Hacker News stories/comments → `site:news.ycombinator.com`. Prefer primary sources; MUST link citations.

Scope filters (`site:`, `inurl:` and their negations) apply to Sources and Citations. Keyword exclusions (`-term`) depend on the provider; Exa skips them with a Note. Date, title and file type may be relaxed with a Note if no sources match. Generated answers remain unfiltered; verify cited URLs against required constraints.

`limit`/`num_search_results` control provider-dependent search breadth or parsed source/citation counts, not entries in generated answer text; `num_search_results` usually takes precedence. `max_tokens` is honored only by supporting providers, not a hard cap on final tool output.
