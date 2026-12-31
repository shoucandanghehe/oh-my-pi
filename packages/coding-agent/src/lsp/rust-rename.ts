import { type AstFindMatch, AstMatchStrictness, astMatch } from "@oh-my-pi/pi-natives";
import { formatPathRelativeToCwd } from "../tools/path-utils";
import { ToolError, throwIfAborted } from "../tools/tool-errors";
import { applyTextEditsToString, flattenWorkspaceTextEdits } from "./edits";
import type { WorkspaceEdit } from "./types";
import { uriToFile } from "./uri";
import { readTextFromDisk } from "./utils";

const TYPES = ["struct $TYPE", "pub struct $TYPE", "use $IMPORT;", "pub use $IMPORT;"];
const FUNCTIONS = ["fn $FN", "fn $FN<$$$>"].flatMap(header =>
	["($$$) { $$$ }", "($$$) -> $RET { $$$ }"].flatMap(body => [header + body, `pub ${header}${body}`]),
);

function contains(outer: AstFindMatch, inner: AstFindMatch): boolean {
	return outer.byteStart < inner.byteStart && inner.byteEnd <= outer.byteEnd;
}

/** Match the bound name, not an intermediate path segment or a name aliased away. */
async function importsName(path: string, name: string, signal?: AbortSignal): Promise<boolean> {
	const group = path.includes("{");
	const result = await astMatch({
		lang: "rust",
		source: `use ${path};`,
		// Match the list itself at any nesting depth, ignoring separators around the leaf.
		selector: group ? "use_list" : undefined,
		patterns: group
			? [name, `$P::${name}`, `$P as ${name}`].map(leaf => `use m::{ $$$, ${leaf}, $$$ };`)
			: [`use $P::${name};`, `use $P as ${name};`],
		strictness: AstMatchStrictness.Ast,
		signal,
	});
	return result.matches.length > 0;
}

/** Rust parses matchers as token_tree_pattern and transcribers as opaque token_tree
 * nodes. Reparse the outer bodies, not patterns or nested macro arguments. */
async function macroCallLine(macro: AstFindMatch, name: string, signal?: AbortSignal): Promise<number | undefined> {
	const bodies = await astMatch({
		lang: "rust",
		source: macro.text,
		patterns: ["macro_rules! m { ($$$) => { $$$ } }"],
		selector: "token_tree",
		limit: macro.text.length,
		signal,
	});
	let end = 0;
	for (const body of bodies.matches) {
		if (body.byteStart < end) continue;
		end = body.byteEnd;
		if (!body.text.includes(name)) continue;
		const calls = await astMatch({ lang: "rust", source: body.text, patterns: [`${name}($$$)`], signal });
		if (calls.matches.length) return macro.startLine + body.startLine + calls.matches[0].startLine - 2;
	}
}

/**
 * rust-analyzer may miss calls in macro_rules! transcribers or introduce an import
 * colliding with a local type. Check only bindings changed by this workspace edit.
 */
export async function checkRustRename(
	edit: WorkspaceEdit,
	oldName: string,
	newName: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<void> {
	if (oldName === newName || !/^\w+$/.test(oldName) || !/^\w+$/.test(newName)) return;
	for (const [uri, edits] of flattenWorkspaceTextEdits(edit)) {
		throwIfAborted(signal);
		const file = uriToFile(uri);
		if (!file.endsWith(".rs")) continue;
		const before = await readTextFromDisk(file);
		const collision = before.includes(newName) && before.includes("struct");
		const checkCalls = before.includes("macro_rules");
		if (!collision && !checkCalls) continue;
		const after = applyTextEditsToString(before, edits);
		const patterns = [
			...(collision ? TYPES : []),
			...(checkCalls ? [...FUNCTIONS, "macro_rules! $MACRO { $$$ }"] : []),
			"mod $MODULE { $$$ }",
			"pub mod $MODULE { $$$ }",
			"{ $$$ }",
		];
		const options = { lang: "rust", signal, limit: Math.max(before.length, after.length) };
		const items = { ...options, patterns, includeMeta: true };
		const original = await astMatch({ ...items, source: before });
		const proposed = await astMatch({ ...items, source: after });
		// An identifier rename preserves item order. Don't infer correspondence if it restructures the file.
		if (original.matches.length !== proposed.matches.length) continue;
		const structs: AstFindMatch[] = [];
		const imports: AstFindMatch[] = [];
		const changed = new Set<AstFindMatch>();
		const functions: AstFindMatch[] = [];
		const macros: AstFindMatch[] = [];
		const scopes: AstFindMatch[] = [];
		for (const [index, item] of proposed.matches.entries()) {
			const prev = original.matches[index].metaVariables;
			const next = item.metaVariables;
			if (next?.TYPE === newName) {
				structs.push(item);
				if (prev?.TYPE === oldName) changed.add(item);
			} else if (next?.IMPORT?.includes(newName) && (await importsName(next.IMPORT, newName, signal))) {
				imports.push(item);
				if (prev?.IMPORT && prev.IMPORT !== next.IMPORT && !(await importsName(prev.IMPORT, newName, signal))) {
					changed.add(item);
				}
			} else if (prev?.FN === oldName && next?.FN === newName) {
				functions.push(item);
			} else if (next?.MACRO && item.text.includes(oldName)) {
				macros.push(item);
			} else if (next?.MODULE || item.text.startsWith("{")) {
				scopes.push(item);
			}
		}
		const scope = (item: AstFindMatch) => scopes.findLast(s => contains(s, item));
		const label = formatPathRelativeToCwd(file, cwd);
		for (const binding of changed) {
			const others = structs.includes(binding) ? [...structs, ...imports] : structs;
			const other = others.find(item => item !== binding && scope(item) === scope(binding));
			if (other) {
				throw new ToolError(
					`Aborted rename: ${newName} would be bound twice in the same scope in ${label}:${binding.startLine} and ${label}:${other.startLine}. No files changed.`,
				);
			}
		}
		if (!functions.length || !macros.length) continue;
		// A macro inside another function can call the renamed free function. A
		// method in an impl or trait is not a free function in that module.
		const lists = await astMatch({
			...options,
			source: after,
			patterns: ["mod m { $$$ }"],
			selector: "declaration_list",
		});
		const free = functions.filter(
			fn => lists.matches.findLast(list => contains(list, fn))?.byteEnd === scope(fn)?.byteEnd,
		);
		if (!free.length) continue;
		for (const macro of macros) {
			const module = scopes.findLast(s => s.metaVariables?.MODULE && contains(s, macro));
			if (!free.some(fn => scope(fn) === module)) continue;
			const line = await macroCallLine(macro, oldName, signal);
			if (line !== undefined) {
				throw new ToolError(
					`Aborted rename: macro_rules! in ${label}:${line} still calls ${oldName}(). No files changed.`,
				);
			}
		}
	}
}
