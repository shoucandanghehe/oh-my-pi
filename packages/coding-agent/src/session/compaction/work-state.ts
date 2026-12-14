import { isSyntheticToolResultMessage, type Tokenizer } from "@oh-my-pi/pi-agent-core";
import { isUrlSchemePath } from "@oh-my-pi/snapcompact";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { prompt, splitPathAndSel } from "@oh-my-pi/pi-utils";
import workStatePrompt from "../../prompts/system/compaction-work-state.md" with { type: "text" };
import type { AstEditToolDetails } from "../../tools/details/ast-edit";
import type { BashToolDetails } from "../../tools/details/bash";
import type { EditToolDetails } from "../../tools/details/edit";
import type { ReadToolDetails } from "../../tools/details/read";
import type { WriteToolDetails } from "../../tools/details/write";
import { formatPathRelativeToCwd } from "../../tools/path-utils";
import { getLatestTodoPhasesFromEntries } from "../../tools/todo";
import type { AsyncJobSnapshotItem } from "../agent-session-types";
import { formatAsyncJobLabel } from "../../async/job-manager";
import { escapeHarnessTags } from "../harness-tags";
import type { SessionEntry } from "../session-entries";
import { fileChangeDispatches } from "../transcript/file-change-calls";
import { jobResultOf } from "../transcript/tool-execution";
import { isUserRequestEntry } from "../transcript/transcript-entry";

/** The audit's last-ten-changed-paths window. Never carry file contents or command output. */
const MAX_FILES = 10;
const MAX_COMMANDS = 3;
const MAX_TOKENS = 1024;

interface Change {
	path: string;
	source?: string;
	line?: number;
	op: "create" | "update" | "delete" | "move" | "write" | "edit";
	partial?: boolean;
}

interface Run {
	command: string;
	outcome: string;
	start: number;
}

/** A single quoted data field: newlines and harness tags cannot introduce additional records. */
function field(text: string): string {
	return escapeHarnessTags(JSON.stringify(text));
}

/** Freeze observed work at commit. The interval after `through` already replays verbatim. */
export function compactionWorkState(
	branch: SessionEntry[],
	through: string | undefined,
	cwd: string,
	running: readonly Pick<AsyncJobSnapshotItem, "type" | "id">[],
	tokenizer: Tokenizer,
): string | undefined {
	const reset = branch.findLastIndex(entry => entry.type === "reset_boundary");
	const boundary = through ? branch.findLastIndex(entry => entry.id === through) : branch.length - 1;
	const request = branch.findLastIndex(entry => {
		if (entry.type === "message" && entry.message.role === "user") {
			return !entry.message.synthetic && !entry.message.steering && entry.message.attribution !== "agent";
		}
		return isUserRequestEntry(entry);
	});
	const calls = new Map<string, { call: ToolCall; index: number }>();
	const changes = new Map<string, Change>();
	const runs: Run[] = [];
	let lastEdit = -1;
	function change(index: number, file: Change): void {
		if (isUrlSchemePath(file.path)) return;
		lastEdit = index;
		const path = formatPathRelativeToCwd(file.path, cwd);
		if (file.source) changes.delete(formatPathRelativeToCwd(file.source, cwd));
		changes.delete(path);
		if (index <= boundary) changes.set(path, { ...file, path });
	}
	function recordAstEdit(index: number, details: unknown): void {
		const edit = details as AstEditToolDetails | undefined;
		if (edit?.applied) for (const file of edit.files ?? []) change(index, { path: file, op: "edit" });
	}
	for (let index = Math.max(request, reset + 1); index < branch.length; index++) {
		const entry = branch[index];
		const message = entry.type === "message" ? entry.message : undefined;
		if (message?.role === "assistant") {
			for (const call of message.content) {
				if (
					call.type === "toolCall" &&
					(call.name === "bash" || call.name === "write" || (call.name === "read" && index > boundary))
				) {
					calls.set(call.id, { call, index });
				}
			}
			continue;
		}
		const job = jobResultOf(entry);
		const result = message?.role === "toolResult" && !isSyntheticToolResultMessage(message) ? message : undefined;
		if (!result && !job) continue;
		const { toolName: name, toolCallId: id } = job ?? result!;
		const { details, isError } = job?.result ?? result!;
		const issued = calls.get(id);
		const path = issued?.call.arguments.path;
		const bash = name === "bash" ? (details as BashToolDetails | undefined) : undefined;
		if (bash?.async?.state !== "running") calls.delete(id);
		if (name === "read" && !isError && index > boundary && typeof path === "string") {
			const target = (details as ReadToolDetails | undefined)?.readTarget ?? splitPathAndSel(path);
			changes.delete(formatPathRelativeToCwd(target.path, cwd));
		}
		if (name === "edit") {
			const outcome = details as EditToolDetails | undefined;
			if (!outcome || outcome.status === "failed" || (isError && outcome.status !== "partial")) continue;
			for (const edit of outcome.perFileResults ?? [outcome]) {
				if (!edit.path || edit.status === "failed" || ("isError" in edit && edit.isError)) continue;
				if (outcome.editedPaths && !outcome.editedPaths.includes(formatPathRelativeToCwd(edit.path, cwd))) continue;
				change(index, {
					path: edit.path,
					source: edit.sourcePath,
					line: edit.firstChangedLine,
					op: edit.op ?? "edit",
					partial: edit.status === "partial",
				});
			}
		}
		if (name === "write" && !isError) {
			const write = details as WriteToolDetails | undefined;
			const file = write?.resolvedPath ?? path;
			if (
				!write?.touchesNoFiles &&
				typeof file === "string" &&
				!(typeof path === "string" && isUrlSchemePath(path))
			) {
				change(index, { path: file, op: "write" });
			}
		}
		for (const { dispatch } of fileChangeDispatches(name, details)) {
			const { path, rename, op } = dispatch.args;
			if (typeof path !== "string") continue;
			if (typeof rename === "string") change(index, { path: rename, source: path, op: "move" });
			else change(index, { path, op: op === "delete" ? "delete" : dispatch.tool });
		}
		if (name === "ast_edit") recordAstEdit(index, details);
		for (const dispatch of bash?.toolCommands ?? []) {
			if (dispatch.tool === "ast_edit" && dispatch.mode === "execute") recordAstEdit(index, dispatch.inner);
		}
		if (name !== "bash" || !issued || index > boundary) continue;
		const command = issued.call.arguments.command;
		if (
			typeof command !== "string" ||
			bash?.service ||
			bash?.backgroundJobs?.length ||
			bash?.async?.state === "running"
		)
			continue;
		if (bash?.toolCommands?.length && bash.access !== "execute") continue;
		let outcome: string;
		if (bash?.timedOut) outcome = "timeout";
		else if (bash?.async?.state === "cancelled") outcome = "cancelled";
		else if (typeof bash?.exitCode === "number") outcome = `exit ${bash.exitCode}`;
		else if (isError || bash?.async?.state === "failed") outcome = "failed";
		else outcome = "exit 0";
		runs.push({ command, outcome, start: issued.index });
	}
	const phases = getLatestTodoPhasesFromEntries(reset < 0 ? branch : branch.slice(reset + 1));
	const open = phases
		.flatMap(phase => phase.tasks)
		.filter(task => task.status === "in_progress" || task.status === "pending");
	const tasks = open
		.sort((a, b) => Number(b.status === "in_progress") - Number(a.status === "in_progress"))
		.map(task => ({ status: task.status, text: field(task.content) }));
	const jobs = running.map(job => ({ type: job.type, id: field(job.id) }));
	const files = [...changes.values()]
		.slice(-MAX_FILES)
		.reverse()
		.map(file => ({
			...file,
			path: field(file.path),
			source: file.source && field(formatPathRelativeToCwd(file.source, cwd)),
		}));
	const commands = runs
		.slice(-MAX_COMMANDS)
		.reverse()
		.map(run => ({
			command: field(formatAsyncJobLabel(run.command)),
			outcome: run.outcome,
			changed: lastEdit > run.start,
		}));
	let omitted = changes.size > files.length || runs.length > commands.length;
	// Shrink the longest list by whole rows, keeping active tasks and the newest changes first.
	const groups = [files, commands, tasks, jobs];
	while (groups.some(group => group.length)) {
		const text = prompt.render(workStatePrompt, { tasks, jobs, files, commands, omitted }).trim();
		if (tokenizer.countTokens(text) <= MAX_TOKENS) return text;
		omitted = true;
		const longest = groups.reduce((a, b) => (a.length >= b.length ? a : b));
		longest.length = Math.floor(longest.length / 2);
	}
	return undefined;
}
