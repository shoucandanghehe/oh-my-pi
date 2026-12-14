/** Local runtime audit. Read raw journal events once; never materialize a full transcript or invoke a judge. */
import * as fs from "node:fs/promises";
import {
	type AuditBatch,
	type AuditTurn,
	AuditUsage,
	CompactionWindows,
	promptTokens,
	summarizeTurns,
} from "@oh-my-pi/omp-stats/audit";
import { classifyAgentType, listAllSessionFiles } from "@oh-my-pi/omp-stats/parser";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { countTokens, Encoding } from "@oh-my-pi/pi-natives";
import {
	formatNumber,
	formatDuration,
	formatPercent,
	isEnoent,
	sanitizeText,
	stableStringifyJson,
} from "@oh-my-pi/pi-utils";
import { COMPOSER_PREDICTION_USAGE_PURPOSE } from "../session/composer-prediction";
import type { ModelUsageEntry } from "../session/session-entries";
import { readPredictionTurns } from "../session/session-index";
import { visitEntriesFromFileStream } from "../session/session-loader";
import { inWindow, type TimeWindow } from "../session/time-window";
import { ASYNC_NOTIFY_MESSAGE_TYPE } from "../session/transcript/messages";
import { isUserRequestEntry } from "../session/transcript/transcript-entry";
import type { EditToolDetails } from "../tools/details/edit";
import { splitPathAndSel } from "../tools/details/read";
import type { CoordinationDetails } from "../tools/details/wait";

class ToolTotals {
	calls = 0;
	results = 0;
	failed = 0;
	partial = 0;
	skipped = 0;
	retries = 0;
	recovered = 0;
	tokens = 0;
}

interface PendingCall {
	batch: AuditBatch;
	totals: ToolTotals;
	call: ToolCall;
	retry: boolean;
}

interface Cohort {
	version: string;
	model: string;
	effort: string;
	context: string;
	usage: AuditUsage;
	offered: number;
	accepted: number;
}

function cohortFor(
	groups: Map<string, Cohort>,
	request: AssistantMessage | ModelUsageEntry,
	version: string,
	effort: string,
): Cohort {
	const model = `${request.provider}/${request.model}`;
	const size = promptTokens(request.usage);
	const context =
		size === 0
			? "unknown"
			: size < 100_000
				? "<100k"
				: size < 300_000
					? "100-300k"
					: size < 500_000
						? "300-500k"
						: "500k+";
	const key = JSON.stringify([version, model, effort, context]);
	let group = groups.get(key);
	if (!group) {
		group = { version, model, effort, context, usage: new AuditUsage(), offered: 0, accepted: 0 };
		groups.set(key, group);
	}
	group.usage.add(request);
	return group;
}

function callSignature(call: ToolCall): bigint {
	const { i: _intent, ...args } = call.arguments;
	return Bun.hash.xxHash64(stableStringifyJson([call.name, args]));
}

/** One pass over main-session calls and results. Only unresolved calls retain arguments. */
class ToolActivity {
	readonly tools = new Map<string, ToolTotals>();
	readonly compactions = new CompactionWindows();
	readonly waits = {
		interrupted: 0,
		elapsed: 0,
		settled: 0,
		other: 0,
		notifyOnly: 0,
		silentRepeats: 0,
		modelMs: 0,
		cost: 0,
	};
	readonly residency = { tokenRequests: 0, crossTurnTokenRequests: 0 };
	#pending = new Map<string, PendingCall>();
	#failed = new Set<bigint>();
	#readPaths = new Set<string>();
	#batches: AuditBatch[] = [];
	#cuts: number[] = [];
	#wake: "interrupted" | "notify" | undefined;
	#resident = 0;
	#prior = 0;

	finishTurn(reset: boolean): void {
		if (this.#cuts.length) this.compactions.compare(this.#batches, this.#cuts);
		this.#batches.length = this.#cuts.length = 0;
		this.#failed.clear();
		this.#readPaths.clear();
		this.#wake = undefined;
		if (reset) {
			this.#pending.clear();
			this.#resident = 0;
		}
		this.#prior = this.#resident;
	}

	compact(anchored: boolean): void {
		this.compactions.count++;
		this.#resident = this.#prior = 0;
		if (anchored) this.#cuts.push(this.#batches.length);
	}

	notice(type: string): void {
		if (this.#wake) this.#wake = type === ASYNC_NOTIFY_MESSAGE_TYPE ? "notify" : undefined;
	}

	/** A wait result precedes its injected messages. Charge the next decision, never the blocked time. */
	decision(message: AssistantMessage): number {
		const calls = message.content.filter(block => block.type === "toolCall");
		const cost = message.usage?.cost?.total ?? 0;
		this.residency.tokenRequests += this.#resident;
		this.residency.crossTurnTokenRequests += this.#prior;
		if (this.#wake === "notify") {
			this.waits.notifyOnly++;
			if (
				calls.length === 1 &&
				calls[0].name === "wait" &&
				!message.content.some(block => block.type === "text" && block.text.trim())
			) {
				this.waits.silentRepeats++;
				this.waits.modelMs += message.duration ?? 0;
				this.waits.cost += cost;
			}
		}
		this.#wake = undefined;
		if (!calls.length) return 0;
		const batch: AuditBatch = { reads: 0, revisits: 0, readTokens: 0, cost };
		this.#batches.push(batch);
		for (const call of calls) {
			let totals = this.tools.get(call.name);
			if (!totals) {
				totals = new ToolTotals();
				this.tools.set(call.name, totals);
			}
			totals.calls++;
			const retry = this.#failed.size > 0 && this.#failed.delete(callSignature(call));
			this.#pending.set(call.id, { batch, totals, call, retry });
		}
		return calls.length;
	}

	result(message: ToolResultMessage): void {
		const pending = this.#pending.get(message.toolCallId);
		if (!pending) return;
		this.#pending.delete(message.toolCallId);
		const { totals, batch, call, retry } = pending;
		totals.results++;
		const details = message.details as { __synthetic?: boolean; executed?: boolean } | undefined;
		if (details?.__synthetic && details.executed === false) {
			totals.skipped++;
			if (retry) this.#failed.add(callSignature(call));
			return;
		}
		if (retry) totals.retries++;
		const status = call.name === "edit" ? (message.details as EditToolDetails | undefined)?.status : undefined;
		if (message.isError || status === "partial" || status === "failed") {
			if (status === "partial") totals.partial++;
			else totals.failed++;
			this.#failed.add(callSignature(call));
		} else if (retry) totals.recovered++;
		let tokens = 0;
		for (const block of message.content) {
			if (block.type === "text") tokens += countTokens(block.text, Encoding.O200kBase);
		}
		totals.tokens += tokens;
		this.#resident += tokens;
		if (call.name === "read" && typeof call.arguments?.path === "string") {
			const { path } = splitPathAndSel(call.arguments.path);
			batch.reads++;
			batch.readTokens += tokens;
			if (this.#readPaths.has(path)) batch.revisits++;
			this.#readPaths.add(path);
		}
		if (call.name === "wait") {
			const d = message.details as CoordinationDetails | undefined;
			if (d?.interrupted) {
				this.waits.interrupted++;
				this.#wake = "interrupted";
			} else if (d?.jobs?.some(job => job.status !== "running")) this.waits.settled++;
			else if (d?.elapsed || d?.hasNewOutput || d?.jobs?.length) this.waits.elapsed++;
			else this.waits.other++;
		}
	}
}

export async function runStatsAudit(window: TimeWindow, json: boolean): Promise<void> {
	const sources = { main: new AuditUsage(), subagent: new AuditUsage(), advisor: new AuditUsage() };
	const background = new Map<string, AuditUsage>();
	const main = new Map<string, Cohort>();
	const predictions = new Map<string, Cohort>();
	const offers = readPredictionTurns();
	const turns = new Map<string, AuditTurn>();
	const activity = new ToolActivity();
	const { tools, compactions, waits, residency } = activity;
	const seen = new Set<string>();
	let malformed = 0;
	let sessions = 0;
	let unanchored = 0;
	// A copied request retains its entry id and timestamp, even across builds.
	for (const path of (await listAllSessionFiles()).sort()) {
		try {
			if (window.since !== undefined && (await fs.stat(path)).mtimeMs < window.since) continue;
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		const agent = classifyAgentType(path);
		let sessionId: string | undefined;
		let inherited: string | undefined;
		let active = false;
		let current: AuditTurn | undefined;
		const anchors = new Map<string, { turn?: AuditTurn; effort: string }>();
		await visitEntriesFromFileStream(
			path,
			entry => {
				if (entry.type === "session") {
					sessionId = entry.id;
					inherited = entry.inheritedThroughEntryId;
					return;
				}
				if (!sessionId) return;
				const message = entry.type === "message" ? entry.message : undefined;
				const key = `${entry.id}:${entry.timestamp}`;
				// Project ownership through metadata and tool rows. Off-branch usage belongs to its
				// original parent, even if a newer user turn has arrived while the request was running.
				let anchor = entry.parentId ? anchors.get(entry.parentId) : undefined;
				if (agent === "main") {
					const user =
						isUserRequestEntry(entry) &&
						!(message?.role === "user" && (message.synthetic || message.attribution === "agent"));
					if (user) {
						let turn = turns.get(key);
						if (!turn) {
							turn = {
								version: "",
								model: "",
								effort: "",
								requests: 0,
								batches: 0,
								calls: 0,
								mainCost: 0,
								backgroundCost: 0,
								unpriced: 0,
								compactions: 0,
							};
							turns.set(key, turn);
						}
						anchor = { turn, effort: anchor?.effort ?? "unknown" };
					} else if (entry.type === "reset_boundary") {
						anchor = { effort: anchor?.effort ?? "unknown" };
					} else if (entry.type === "thinking_level_change") {
						anchor = { turn: anchor?.turn, effort: entry.thinkingLevel ?? "unknown" };
					}
					if (anchor) anchors.set(entry.id, anchor);
					if (
						entry.activeLeafId === undefined &&
						entry.type !== "model_usage" &&
						(anchor?.turn !== current || entry.type === "reset_boundary")
					) {
						activity.finishTurn(!anchor?.turn);
						current = anchor?.turn;
					}
				}
				if (inherited) {
					if (entry.id === inherited) inherited = undefined;
					return;
				}
				if (!inWindow(Date.parse(entry.timestamp), window)) return;
				if (entry.type === "model_usage" || message?.role === "assistant" || entry.type === "compaction") {
					if (seen.has(key)) return;
					seen.add(key);
				}
				const version = entry.runtime?.version ?? "unknown";
				const effort = anchor?.effort ?? "unknown";
				const turn = anchor?.turn;
				if (entry.type === "model_usage") {
					let usage = background.get(entry.purpose);
					if (!usage) {
						usage = new AuditUsage();
						background.set(entry.purpose, usage);
					}
					usage.add(entry);
					if (agent !== "main") return;
					if (turn) {
						if (entry.usage?.cost?.total == null) turn.unpriced++;
						else turn.backgroundCost += entry.usage.cost.total;
					}
					if (entry.purpose === COMPOSER_PREDICTION_USAGE_PURPOSE) {
						const group = cohortFor(predictions, entry, version, effort);
						const id = `${sessionId}:${entry.parentId}`;
						const match = offers?.get(id);
						if (match && entry.stopReason === "stop" && entry.completion?.offered !== false) {
							group.offered += match.offered;
							group.accepted += match.accepted;
							offers?.delete(id);
						}
					}
					return;
				}
				if (message?.role === "assistant") sources[agent].add(message);
				if (agent !== "main") return;
				if (entry.type === "compaction") {
					activity.compact(turn !== undefined);
					if (turn) turn.compactions++;
					return;
				}
				const custom = entry.type === "custom_message" ? entry : message?.role === "custom" ? message : undefined;
				if (custom && !custom.excludeFromContext) activity.notice(custom.customType);
				if (message?.role === "assistant") {
					active = true;
					const group = cohortFor(main, message, version, effort);
					const calls = activity.decision(message);
					const cost = message.usage?.cost?.total;
					if (turn) {
						if (!turn.requests) {
							turn.version = version;
							turn.model = group.model;
							turn.effort = effort;
						}
						turn.requests++;
						turn.calls += calls;
						if (calls) turn.batches++;
						if (cost == null) turn.unpriced++;
						else turn.mainCost += cost;
					} else unanchored++;
				} else if (message?.role === "toolResult") activity.result(message);
			},
			{ onMalformedRecord: () => malformed++ },
		);
		activity.finishTurn(true);
		if (active) sessions++;
	}
	const report = {
		since: window.since,
		until: window.until,
		sessions,
		malformed,
		unanchored,
		main: sources.main.summary(),
		subagent: sources.subagent.summary(),
		advisor: sources.advisor.summary(),
		background: Array.from(background, ([purpose, usage]) => ({ purpose, ...usage.summary() })),
		cohorts: Array.from(main.values(), ({ version, model, effort, context, usage }) => ({
			version,
			model,
			effort,
			context,
			...usage.summary(),
		})),
		predictionIndex: offers !== undefined,
		predictions: Array.from(predictions.values(), ({ usage, ...group }) => ({
			...group,
			...usage.summary(),
			acceptanceRate: group.offered ? group.accepted / group.offered : null,
			costPerOffer: group.offered && !usage.unpriced ? usage.cost / group.offered : null,
			costPerAcceptance: group.accepted && !usage.unpriced ? usage.cost / group.accepted : null,
		})),
		turns: summarizeTurns([...turns.values()].filter(turn => turn.requests > 0)),
		tools: Array.from(tools, ([name, totals]) => ({ name, ...totals })),
		residency,
		compactions: compactions.summary(),
		waits,
	};
	if (json) {
		console.log(JSON.stringify(report));
		return;
	}
	const money = (value: number | null) => (value === null ? "n/a" : `$${value.toFixed(2)}`);
	const percent = (value: number | null) => (value === null ? "n/a" : formatPercent(value));
	const { turns: tasks, compactions: cuts } = report;
	const counts = [tasks.requests.p50, tasks.requests.p90, tasks.requests.p95].map(n =>
		n === null ? "–" : formatNumber(n, 2),
	);
	const lines = [
		`${sessions} main sessions · ${tasks.count} user turns (${tasks.withTools} with tools) · ${unanchored} unanchored requests`,
		`Per turn p50 / p90 / p95: ${counts.join(" / ")} requests · ${money(tasks.cost.p50)} / ${money(tasks.cost.p90)} / ${money(tasks.cost.p95)} incl. linked background`,
		`Top ${tasks.topDecile.count} tool turns: ${percent(tasks.topDecile.batchShare)} of batches`,
		`10+ batches: ${tasks.byWorkload.tenPlusBatches.count} turns · median ${money(tasks.byWorkload.tenPlusBatches.cost.p50)}`,
		"\nRecorded API-equivalent usage",
	];
	for (const row of [
		{ purpose: "main", ...report.main },
		{ purpose: "subagent", ...report.subagent },
		{ purpose: "advisor", ...report.advisor },
		...report.background,
	]) {
		const latency = row.ttftMs.p50 === null ? "" : ` · TTFT p50 ${formatDuration(row.ttftMs.p50)}`;
		lines.push(
			`${sanitizeText(row.purpose)}: ${row.requests} requests · ${money(row.cost)}${row.unpriced ? ` + ${row.unpriced} unpriced` : ""} · input ${formatNumber(row.input)} · cache read ${formatNumber(row.cacheRead)} (${percent(row.cacheRate)}) · peak ${formatNumber(row.peakContext)}${latency}`,
		);
	}
	if (report.predictions.length) {
		lines.push(`\nPrediction alternatives${offers ? "" : " (index unavailable)"} · inserted/offered`);
		for (const row of report.predictions)
			lines.push(
				`${sanitizeText(`${row.version} ${row.model} ${row.effort} ${row.context}`)}: ${row.requests} requests · ${percent(row.cacheRate)} cached · ${money(row.cost)} · ${row.accepted}/${row.offered} (${percent(row.acceptanceRate)}) · ${money(row.costPerAcceptance)}/insert`,
			);
	}
	lines.push(
		`\nWaits: ${waits.settled} settled · ${waits.elapsed} elapsed · ${waits.interrupted} interrupted · ${waits.other} other`,
		`Silent repeats after notify alone: ${waits.silentRepeats}/${waits.notifyOnly} · ${formatDuration(waits.modelMs)} model time · ${money(waits.cost)}`,
		`Compactions: ${cuts.count} · ${cuts.paired} paired ±${cuts.batchesPerSide} batches · reads ${cuts.before.reads} → ${cuts.after.reads} · revisits ${cuts.before.revisits} → ${cuts.after.revisits}`,
		`Tool text carried across turns (estimate): ${percent(residency.tokenRequests ? residency.crossTurnTokenRequests / residency.tokenRequests : null)} of token-requests`,
	);
	for (const row of report.tools)
		lines.push(
			`${sanitizeText(row.name)}: ${row.calls} calls · ${formatNumber(row.tokens)} tokens · ${row.failed} failed · ${row.partial} partial · ${row.recovered}/${row.retries} exact retries recovered`,
		);
	if (malformed) lines.push(`${malformed} malformed journal records skipped`);
	console.log(lines.join("\n"));
}
