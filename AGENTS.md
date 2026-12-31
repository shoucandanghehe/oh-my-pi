# Development Rules

## Default Context

This repo contains multiple packages, but **`packages/coding-agent/`** is the primary focus. Unless otherwise specified, assume work refers to this package.

**Terminology**: When the user says "agent" or asks "why is agent doing X", they mean the **coding-agent package implementation**, not you (the assistant). The coding-agent is a CLI tool — questions about its behavior refer to code in `packages/coding-agent/`, not your current session.

### Package Structure

|Package|Description|
|---|---|
|`packages/ai`|Multi-provider LLM client with streaming support|
|`packages/catalog`|Model catalog: bundled models.json, provider descriptors, model identity/classification|
|`packages/agent`|Agent runtime with tool calling and state management|
|`packages/coding-agent`|Main CLI application (primary focus)|
|`packages/tui`|UI library: reactive JSX nodes, terminal and native (TSP) renderers, terminal driver, text, theme|
|`packages/natives`|Bindings for native text/image/grep operations|
|`packages/stats`|Local observability dashboard (`omp stats`)|
|`packages/omptype`|ArkType-compatible schema validation with a lazy JIT runtime|
|`packages/utils`|Shared utilities (logger, streams, temp files)|
|`crates/natives`|Rust crate for performance-critical text/grep ops|
|`site`|omp.sh landing + docs (React/Vite; own install, not a workspace member); `bun run site:deploy` → Cloudflare Pages|

**Catalog import convention**: code in this repo imports catalog _values_ (bundled models, model-thinking helpers, identity, descriptors, model manager/cache) from `@oh-my-pi/pi-catalog/<module>` — never via `@oh-my-pi/pi-ai`. The pi-ai barrel re-exports only the model/effort _types_ its own signatures use (`Model`, `Api`, `ThinkingConfig`, `Effort`, …); type-only imports of those from `@oh-my-pi/pi-ai` are fine.

## Scoped rules

Before work in a matching area, MUST read the corresponding `.omp/skills/<name>/SKILL.md` (or `skill://<name>`). Reuse loaded rules.

## GitHub

- Before posting a GitHub comment or creating an issue, MUST show the target and proposed text and obtain user confirmation. An explicit instruction to post supplied text to a specified target already counts as confirmation.
- A request to address or fix PR feedback permits drafting replies, not posting them without confirmation. A request only to get or check comments is read-only.
- When authorized to resolve review feedback, MUST verify the fix, obtain approval for a factual reply citing the change and verification, and post it in the existing thread before resolving. NEVER resolve if the reply is unapproved or posting fails.
- Permission to work on a PR does not authorize unrelated comments or issue creation.

### Pull requests

When authorized to create or edit a contributor-submitted PR, follow the checklist below. RoboOMP-managed PRs follow their dedicated workflow and enforced PR body format instead.

- MUST read `CONTRIBUTING.md` and `.github/PULL_REQUEST_TEMPLATE.md` first. Preserve the template sections and checklist, including when shortening an existing description.
- MUST obtain at least one sentence written by the contributor in their own words explaining what changed and why, as required by `CONTRIBUTING.md`. If it is missing, ask the contributor; NEVER generate a substitute. Preserve that sentence during edits.
- For user-facing changes, MUST follow the [Changelog](#changelog) attribution rules. Internal issue fixes keep their issue links. For external contributions, add the PR link and contributor credit after GitHub assigns the number, then push the entry before marking the changelog checklist item complete.
- MUST read back the published PR description after creating or editing it. Check only verified checklist items; explain skipped or inapplicable checks in `Testing`.

## Code Quality

- No `any` unless absolutely necessary.
- **NEVER use `ReturnType<>`** — use the actual type name.
- **NEVER use inline imports** — no `await import()`, no `import("pkg").Type` in type positions, no dynamic type imports. Always top-level.
- Check `node_modules` for external API types instead of guessing.
- **Barrel exports**: prefer `export * from "./module"` over named re-exports, including `export type { ... } from`. In pure `index.ts` barrels, use star re-exports even for single-specifier cases. If stars create ambiguity, remove the redundant export path; do not keep duplicates.
- **Class privacy**: use ES `#private` fields; leave externally accessible members bare. **No `private`/`protected`/`public` keyword on fields or methods**, except on **constructor parameter properties** where TypeScript requires it (e.g. `constructor(private readonly session: ToolSession)`).
- **Promises**: use `Promise.withResolvers()` instead of `new Promise((resolve, reject) => ...)`.
- **Prompts**: never build prompts in code (no inline strings, template literals, or concatenation). Prompts live in static `.md` files; use the Jinja-style template syntax (`{{ value }}`, `{% if %}`, `{% for %}`; see `packages/utils/src/template.ts`) for dynamic content. Import them via `import content from "./prompt.md" with { type: "text" }` — not `readFile`.
- **Judge questions**: one JSON file per feature (`src/prompts/judge/<feature>.json`) maps question ids to `{ instructions, criteria? }`. Load it with `judgeQuestions(file)` from `@oh-my-pi/pi-ai`; fill templated instructions with `renderQuestion(question, context)`. `criteria` sets the kind: a list of levels → score, omitted or `true`/`false` keys only → yes/no, any other labels → choice (`{}` when the caller supplies the labels). Choice labels and answer types come from the JSON keys.
- **Worker scripts**: use `worker-entrypoints` for CLI re-entry, packaging and smoke tests.

## Central Utilities

Before writing a helper, check whether one already exists — `packages/coding-agent/src/utils/`, `@oh-my-pi/pi-utils`, `@oh-my-pi/pi-tui`, and the domain modules next to your callsite. This applies to **everything**: VCS wrappers, formatting/truncation/path-display helpers, image handling, clipboard, streams, temp files, caching. The central versions carry hardening a fresh copy always loses (timeouts, output caps, non-interactive env, lock avoidance, caching, TUI sanitization).

- Search first: `grep` for the operation before implementing it. Two implementations of the same thing is a bug even when both work.
- Examples of the pattern: `@oh-my-pi/pi-natives/vcs` and `src/utils/active-repo-context.ts` are the only sanctioned way to run git/jj (`import * as vcs from "@oh-my-pi/pi-natives/vcs"` — never hand-spawn via `$`/`Bun.spawn`); rendering goes through the helpers in `tui-rendering` (`replaceTabs`, `truncateToWidth`, `shortenPath`, `PREVIEW_LIMITS`) rather than ad-hoc string math.
- Missing capability? Extend the central helper (new option, new sub-function on the namespace) and call it — don't fork its logic locally.

## Bun Over Node

Use Bun APIs where they provide a cleaner alternative; fall back to `node:*` only for what Bun doesn't cover. **Never spawn shell commands for operations with proper APIs** (e.g., don't `Bun.spawnSync(["mkdir", "-p", dir])` — use `mkdirSync`).

For file I/O, processes, streams and platform utilities, use `bun-io`. Always namespace-import `node:fs`, `node:path` and `node:os`.

## Model and provider changes

Use `model-catalog`. Policy MUST live in the KDL rule tree; NEVER hard-code model/provider policy in TypeScript or hand-edit generated `models.json` or `compat/rules.json`.

## Changing a Setting's Default

Changing the default of any setting shown in `/settings` MUST come with an entry in `DEFAULT_CHANGES` (`packages/coding-agent/src/modes/default-changes.ts`): after the update, omp asks users who set their own value whether to keep it or try the new default. Users on the default move to the new one without a question. `bun check` fails without an entry.

- Write four short texts for the user, in terms of what they will notice: `about` (what the setting decides), `before` (what omp does under the old default), `now` (what it does under the new one), `why` (why they might want the new default). Read the code behind both values first; NEVER guess from the setting's name or copy its description.
- `why` names a benefit for the user, not for the implementation. If the new default costs them something, say so in `now`.
- Keep `about` to one line and the rest short: everything must fit an 80x24 terminal (a test checks).
- Changed defaults are tracked per setting in `~/.omp/agent/seen-defaults.json` (never in `config.yml` or `CURRENT_SETUP_VERSION`) — do not bump `CURRENT_SETUP_VERSION` for a default change.
- For booleans and 2-value enums, any non-default override is prompted; for 3+ enums, strings, numbers, arrays, and records, only users whose value matches a prior default are prompted by default — pass `{ audience: "any" }` only when a new default warrants prompting custom-value users too.
- NEVER delete or edit the entry of a released change; append another. Old entries let users who skipped releases get accurate copy for their value.
- Changing a default again before its first change is released: update the unreleased entry's `now`/`why` (or append a second entry if a canary already shipped the intermediate default).
- Write `{ unannounced: "<reason>" }` instead of the texts only when nobody should be prompted (e.g. a silent or internal change where asking would not make sense).
- NEVER edit `packages/coding-agent/scripts/setting-defaults.json` to silence the check: it records the last release's defaults, and only the release script updates it.

## Shell Command Behavior Lives in the Builtins

**NEVER pattern-match bash command text in TypeScript** to detect, rewrite, or annotate what a command does (flag misuse, argument quirks, output fixes). Regexes and tokenizers over the raw string miss quoting, expansion, variables, aliases, and wrappers (`xargs`, `timeout`), and drift from the utility's real argument model.

Fix the command in its Rust builtin, `crates/builtins/src/<cmd>.rs`: `rewrite_argv` sees the expanded argv before clap parses it and can refuse with a usage error; `run` owns output and diagnostics. Derive flag facts (which options take values, aliases) from the utility's clap `Command`, never a copied table. Example: `refuse_grep_recursion` in `crates/builtins/src/rg.rs` rejects grep-style `rg -rn`.

## Logging and CLI Output

Code that may run while the TUI, RPC, SDK, workers, or background runtimes are active MUST NOT use `console.log`/`error`/`warn`; it corrupts rendering or protocols. Use the centralized logger:

```typescript
import { logger } from "@oh-my-pi/pi-utils";

logger.error("MCP request failed", { url, method });
logger.warn("Theme file invalid, using fallback", { path });
logger.debug("LSP fallback triggered", { reason });
```

Logs go to `~/.omp/logs/omp.YYYY-MM-DD.log` with automatic rotation; `bun test` processes write theirs to a per-user `omp-test-logs-<uid>/` under the OS temp dir instead. Standalone CLI commands that exit without entering the TUI MAY use `console.*` or process streams for intentional user-facing output. Keep structured stdout clean. This exception is semantic, not filename-based; shared code must use `logger` or an explicit output sink.

## TUI Sanitization

Use `tui-rendering` for all tool renderers and streaming previews. Sanitize every display path, including errors.

## Commands

- In this fork, after verifying each independent change, MUST commit it immediately with `git commit -S` unless the user asks to hold it. Stage only that change, its tests and related release notes. If signing fails, stop and report it. Push only on explicit request.
- Never use `tsc`/`npx tsc` — always `bun check`.
- **Sync `node_modules` before blaming `main` for `bun check` failures.** Run `bun install --frozen-lockfile` (plain `bun install` only when editing `package.json` dependencies) in any fresh worktree, after pulling/rebasing `package.json`/`bun.lock`, and **before dismissing `oxfmt --check`, `oxlint`, or `check:types` failures on untouched files as pre-existing on `main`**. Copy-on-write worktrees (`/wt`, `omp worktree add`) clone the source checkout's `node_modules/` as-is, so stale `oxfmt`, `oxlint`, or `@types/bun` execute without `command not found` and fail on clean files; plain `git worktree add` omits `node_modules/` and `prepare` outputs altogether.
  - AVOID `--ignore-scripts`, **including `ignore-scripts=true` in `~/.npmrc` or project `.npmrc`, which Bun obeys** (or follow it with `bun run prepare`): root `prepare` generates gitignored `packages/coding-agent/src/export/html/viewer.generated.json` (statically imported, so missing it fails `check:types` with `TS2307`) and `packages/coding-agent/src/tools/browser/relay/extension.generated.json` (loaded by `browser-relay` in source checkouts).
  - NEVER symlink another checkout's `node_modules` into a worktree: with Bun's hoisted linker, `node_modules/@oh-my-pi/*` (`../../packages/*`) resolves inside the linked checkout instead of the worktree, inherits stale dependencies, and skips `prepare`.
- Rust code, builds and verification: use `rust-build`. Run `bun run test:rs`, never `cargo test` directly.
- Merge commits (maintainer merges of PRs) follow: `Merge PR #<number>: <conventional PR subject> (@<author>)` — e.g. `Merge PR #6386: feat(catalog): add native Meta Model API provider (@eggpeat)`.

## Testing Guidance

Test the contract the system exposes — not the easiest internal detail to assert.

- Every new test must defend one **concrete, externally observable contract**: behavior, output shape, state transition, error mapping, or a regression-prone parsing boundary. If you cannot name the contract, do not add the test.

### Good vs. bad test filter

- **Name the failure mode.** Every test MUST state what a consumer observes if it regresses. Cannot name one? NEVER add it.
- **Good: transformation.** One fixture MAY prove parse/render/normalize/encode/resolve behavior when output is computed, not echoed.
- **Good: branch or boundary.** Distinct inputs, empty values, malformed input, version/provider routing, and state transitions MUST prove distinct outcomes.
- **Good: external contract.** Exact bytes/shape MAY be asserted when a provider, parser, protocol, or persisted consumer reads them.
- **Good: precedence or negative contract.** Keep explicit `false`/override-wins assertions and required absence only when they prevent a documented leak, downgrade, 400, or incompatible wire field.
- **Good: regression.** A repro MUST trigger the prior real failure path and assert the corrected observable result.
- **Bad: static echo.** NEVER test a constructor/builder merely copied a fixture or baked constant into an in-memory config/metadata field.
- **Bad: success passthrough.** NEVER assert `fn(x) === x` when `x` was already supplied/declared valid; assert a transform, rejection, or downstream effect instead.
- **Bad: wording/defaults.** NEVER assert prompt/UI boilerplate, a default literal, object existence, non-empty output, or length growth without a consumer contract.
- **Bad: duplicate rows.** Parameterized/loop rows MUST each cover a distinct branch, provider/model path, or consumer contract; delete same-path duplicates.
- **Metadata exception.** Exact metadata, identity, ordering, or `undefined` MAY remain only when a downstream consumer depends on it and the test establishes branch, precedence, negative-contract, wire, or regression evidence.
- **Termination exception.** For cyclic/large inputs, assert a bounded output, surfaced error, or state change; bare `not.toThrow()` is insufficient.
- No placeholder tests, tautologies, or "the code ran" assertions (`expect(true).toBe(true)`, bare `not.toThrow()`, non-empty string checks, length-grew checks, "prompt exists" checks without semantic assertion).
- Prefer contract-level tests over implementation details. Avoid asserting internal helper wiring, field assignment, singleton identity, incidental ordering, prompt boilerplate, or passthrough option forwarding unless another component depends on that exact detail.
- Don't duplicate coverage across abstraction levels. If an integration test already proves the behavior, drop the narrower unit test that restates it through mocks.
- Tests **must be full-suite safe**, not just file-local safe. No long-lived file-wide mutations of `Bun.*`, `process.platform`, `process.env`, or `Bun.env` when a narrower seam exists. Prefer per-test `vi.spyOn(...)` with `vi.restoreAllMocks()` in `afterEach`. A test that passes alone but poisons later files is broken.
- **Never use `mock.module()`**. Bun's `mock.module()` mutates the global module registry and leaks across files ([oven-sh/bun#12823](https://github.com/oven-sh/bun/issues/12823)). Use `spyOn` on the imported module object instead. For pass deps, import the pass and spy on `.run`. For package deps, namespace-import and spy on the exported function.
- For lifecycle/stateful code, prefer one test per invariant or transition over several tiny tests asserting one field each from the same transition.
- For error handling, trigger the real failure path and assert the surfaced contract — don't instantiate error classes directly or inspect internal metadata.
- Smoke tests are acceptable only when they catch a failure mode narrower tests would miss. "Package boots" or "command starts" alone is not enough.
- Assert exact strings, ordering, and formatting only when downstream code parses or depends on the exact bytes. Otherwise assert semantic content.
- Compile-time guarantees → type checks/type tests, not runtime placeholders.
- **Never source-grep.** A test that reads an implementation file (`.ts`/`.rs`/build script) and asserts on its _text_ — `expect(src).toContain("someCall()")`, `.toMatch(/import .../)`, `.not.toContain("oldName")`, or "comment must say X" — is banned. It tests how code _looks_, not what it _does_: it breaks on harmless refactors (comment reflow, rename, import reorder) and passes while the behavior is broken. Assert the observable contract instead (run the code, check output/state/error), use the runtime smoke probe for wiring you cannot exercise in-process, and enforce structural invariants (no value-import of X, no self-import) with a type test or an oxlint rule — never a string scan of the source. (Reading a file your code _wrote_ — apply-patch result, generated bundle, temp fixture — and asserting on that output is fine; that is behavior, not a source grep.)
- Don't add tests for tiny low-risk changes unless they protect a real contract or fix a regression-prone edge case.
- Prefer focused package-local verification for the changed area.

## Changelog

For user-facing changes, update `packages/*/CHANGELOG.md` under `[Unreleased]`. Follow `release-notes` for format, attribution and releases. Never change a released section.
