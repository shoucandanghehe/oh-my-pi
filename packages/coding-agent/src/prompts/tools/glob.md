Glob files/dirs: host paths (`;`-separated) or one internal-URL scope (`local://*.md`, `omp://**/*.md`); pass multiple internal-URL scopes in separate calls; default workspace root.
`gitignore` and `hidden` default true; ignored dotfiles need `gitignore: false`. Traversal always excludes `.git` entries regardless of these flags; an exact existing file path bypasses traversal. Newest-first by directory; dirs end `/`.
A `!glob` entry excludes matching files and folders below the searched paths (`src/**/*.ts;!**/*.test.ts`).
`{a,b}` alternates; braces without a comma (`{rule}*.md`) are literal. No backslash escapes: `[*]`, `[?]`, `[[]` match those literally. Separate globs with `;`; a space between globs that each start with a glob token or a directory (`*.ts *.md`, `src/*.ts test/*.ts`) also splits, otherwise it stays part of the name.
{% if eagerDelegation or hasFind %}
{% if hasFind %}Behavior search → `find`.{% endif %}
{% if eagerDelegation %}Task active and spawning permitted? Multi-round discovery → {% if scoutAvailable %}Task + scout{% else %}Task{% endif %}. Otherwise discover directly.{% endif %}
{% endif %}
