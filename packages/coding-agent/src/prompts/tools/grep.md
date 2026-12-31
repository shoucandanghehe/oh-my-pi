Regex: Rust, then PCRE2. Stray parentheses may silently match literally; whole-pattern literal fallback reports a notice.
`path`: `;`-separated files, directories, globs or internal URLs (`local://a.log;local://b.log`); default `.`. HTTP(S) URLs supported. Default case-sensitive, gitignore respected.
Caps: {{ filesPerPage }} files/page, {{ multiFileMatches }} matches/file in multi-file scopes, {{ singleFileMatches }} in a single file. `skip` pages files, not matches; narrow the pattern or use a file-only selector (`src/foo.ts:50-100`) for omitted matches.
Directory/glob searches and cross-line patterns (literal `\n`/`\\n`) cover only the first {{ prefixMiB }} MiB per file. Line selectors filter matches after search. For later content, use `read` or a single-line regex on the named file.
Bare glob `*.ts` matches any depth; `dir/*.ts` only `dir`'s direct children (`dir/**/*.ts` recurses).
A `!glob` entry excludes matching files and folders below the searched paths (`src;!**/*.test.ts`).
{% if hasFind %}Behavior/unknown symbol → `find`; literals/regex → `grep`.{% endif %}
{% if eagerDelegation %}Task active and spawning permitted? Multi-round search MUST use {% if scoutAvailable %}Task + scout{% else %}Task{% endif %}, not chained calls. Otherwise search directly.{% endif %}
