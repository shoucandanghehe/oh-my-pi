import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { pluralize, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import { formatCurrentTime, formatMemories } from "../hindsight/content";
import recallDescription from "../prompts/tools/recall.md" with { type: "text" };
import type { ToolSession } from ".";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { hasRecallBackend, logFailure, requireHindsight, requireMnemopi } from "./memory-tool-support";

const query = type("string").describe("natural language search query");
const mnemopiRecallSchema = type({ query });
const hindsightRecallSchema = type({
	query,
	"types?": type("'world' | 'experience' | 'observation'")
		.array()
		.atLeastLength(1)
		.describe("fact types; observation searches consolidated summaries"),
	"scope?": type("'project' | 'global'").describe("narrow a tagged bank to this project or untagged memories"),
	"since?": type("string").describe("mentioned at or after this ISO date or timestamp"),
	"until?": type("string").describe("mentioned before this ISO date or timestamp"),
	"budget?": type("'low' | 'mid' | 'high'").describe("retrieval effort"),
});

type MemoryRecallSchema = typeof mnemopiRecallSchema | typeof hindsightRecallSchema;
export type MemoryRecallParams = typeof hindsightRecallSchema.infer;

export class MemoryRecallTool implements AgentTool<MemoryRecallSchema> {
	readonly name = "recall";
	readonly approval = "read" as const;
	readonly label = "Recall";
	get description(): string {
		return prompt.render(recallDescription, {
			hindsight: cfgMemoryBackend.get(this.session.settings) === "hindsight",
			memoryEditAvailable:
				cfgMemoryBackend.get(this.session.settings) === "mnemopi" &&
				this.session.isToolActive?.("memory_edit") === true,
		});
	}
	get parameters(): MemoryRecallSchema {
		return cfgMemoryBackend.get(this.session.settings) === "hindsight" ? hindsightRecallSchema : mnemopiRecallSchema;
	}
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Search memory for relevant prior context";

	constructor(private readonly session: ToolSession) {}

	docTopics(): Record<string, string> {
		if (this.session.sessionManager?.isMemoryDisabled?.()) return {};
		const deferred = this.session.getHindsightSessionState?.()?.mentalModelsSnapshot.onDemand;
		return deferred ? { conventions: deferred.conventions } : {};
	}

	static createIf(session: ToolSession): MemoryRecallTool | null {
		if (session.sessionManager?.isMemoryDisabled?.()) return null;
		return hasRecallBackend(session) ? new MemoryRecallTool(session) : null;
	}

	async execute(_id: string, params: MemoryRecallParams, signal?: AbortSignal): Promise<AgentToolResult> {
		if (this.session.sessionManager?.isMemoryDisabled?.()) throw new Error("Memory is off for this session.");
		return untilAborted(signal, async () => {
			const found = await this.#recall(params);
			if (!found)
				return { content: [{ type: "text", text: "No relevant memories found." }], details: {}, useless: true };
			const text = `Found ${found.count} relevant ${pluralize("memory", found.count)} (as of ${formatCurrentTime()} UTC):\n\n${found.formatted}`;
			return { content: [{ type: "text", text }], details: {} };
		});
	}

	/** The backend's matches, formatted; `undefined` when nothing matched. */
	#recall(params: MemoryRecallParams): Promise<{ count: number; formatted: string } | undefined> {
		const { query, scope, since, until } = params;
		if (cfgMemoryBackend.get(this.session.settings) === "mnemopi") {
			const state = requireMnemopi(this.session);
			return logFailure("recall", { backend: "mnemopi", bank: state.config.bank }, async () => {
				const results = await state.recallResultsScoped(query);
				if (results.length === 0) return undefined;
				return { count: results.length, formatted: state.formatScopedRecallWithIds(results) };
			});
		}
		const state = requireHindsight(this.session);
		return logFailure("recall", { bankId: state.bankId }, async () => {
			if (scope && !state.recallTags?.length) {
				throw new Error("scope requires a project-tagged bank. Omit it to search the current bank.");
			}
			const start = since === undefined ? -Infinity : Date.parse(since);
			const end = until === undefined ? Infinity : Date.parse(until);
			if (!(start < end)) throw new Error("Use ISO dates or timestamps with since earlier than until.");
			const types = params.types ?? state.config.recallTypes;
			const response = await state.client.recall(state.bankId, query, {
				budget: params.budget ?? state.config.recallBudget,
				maxTokens: state.config.recallMaxTokens,
				types: types.length ? types : undefined,
				tags: scope === "global" ? [] : state.recallTags,
				tagsMatch: scope === "global" ? "exact" : scope === "project" ? "any_strict" : state.recallTagsMatch,
				temporalWindow:
					since && until ? { start: new Date(start).toISOString(), end: new Date(end).toISOString() } : undefined,
			});
			let results = response.results ?? [];
			if (since || until) {
				results = results.filter(hit => {
					const date = Date.parse(hit.mentioned_at ?? "");
					return date >= start && date < end;
				});
			}
			if (results.length === 0) return undefined;
			return { count: results.length, formatted: formatMemories(results, true) };
		});
	}
}
