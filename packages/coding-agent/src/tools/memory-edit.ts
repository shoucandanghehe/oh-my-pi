import { type } from "@oh-my-pi/omptype";
import { prompt } from "@oh-my-pi/pi-utils";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import memoryEditDescription from "../prompts/tools/memory-edit.md" with { type: "text" };
import type { ToolSession } from ".";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { hasRecallBackend, requireHindsight, requireMnemopi } from "./memory-tool-support";

const memoryEditSchema = type({
	op: type("'update' | 'forget' | 'invalidate'").describe("memory edit operation"),
	id: type("string").describe("memory id from recall output"),
	"content?": type("string").describe("replacement content for update"),
	"importance?": type("number").describe("replacement importance for update (0–1)"),
	"replacement_id?": type("string").describe("replacement memory id for invalidate"),
});

const proposalSchema = type({
	op: type("'propose'").describe("draft a correction for human review"),
	id: type("string").describe("target memory id from recall"),
	content: type("string").describe("proposed corrected statement"),
	source_id: type("string").describe("fact id with a direct source passage"),
	quote: type("string").describe("short verbatim excerpt from memory://<source_id>/source"),
});

type MemoryEditSchema = typeof memoryEditSchema | typeof proposalSchema;
export type MemoryEditParams = MemoryEditSchema["infer"];

export class MemoryEditTool implements AgentTool<MemoryEditSchema> {
	readonly name = "memory_edit";
	readonly approval = "read" as const;
	readonly label = "Memory Edit";
	get description(): string {
		return prompt.render(memoryEditDescription, {
			hindsight: cfgMemoryBackend.get(this.session.settings) === "hindsight",
		});
	}
	get parameters(): MemoryEditSchema {
		return cfgMemoryBackend.get(this.session.settings) === "hindsight" ? proposalSchema : memoryEditSchema;
	}
	readonly strict = true;
	readonly loadMode = "discoverable";
	get summary(): string {
		return cfgMemoryBackend.get(this.session.settings) === "hindsight"
			? "Propose a Hindsight correction with a verified source quote (read-only)"
			: "Update, forget, or invalidate Mnemopi memories";
	}

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): MemoryEditTool | null {
		if (session.sessionManager?.isMemoryDisabled?.()) return null;
		return hasRecallBackend(session) ? new MemoryEditTool(session) : null;
	}

	async execute(_id: string, params: MemoryEditParams): Promise<AgentToolResult> {
		if (this.session.sessionManager?.isMemoryDisabled?.()) throw new Error("Memory is off for this session.");
		if (params.op === "propose") {
			const state = requireHindsight(this.session);
			const { id, content, source_id, quote } = params;
			const { memory: source, chunk } = await state.getMemorySource(source_id);
			if (!quote.trim() || !chunk.chunk_text.includes(quote)) {
				throw new Error(`Quote not found verbatim in memory://${source_id}/source.`);
			}
			const target = id === source_id ? source : await state.getScopedMemory(id);
			if (target.state !== "valid" || source.state !== "valid") {
				throw new Error(
					"A correction needs an active target and source fact. Repeat recall to check their current state.",
				);
			}
			if (!content.trim() || content.trim() === target.text?.trim()) {
				throw new Error("Supply a correction that changes the current statement.");
			}
			const text = [
				`Proposed correction for memory://${id} (review only; bank unchanged)`,
				`Current: ${target.text}`,
				`Proposed: ${content}`,
				`Evidence: memory://${source_id}/source (document ${chunk.document_id}, chunk ${chunk.chunk_id})`,
				quote,
			].join("\n");
			return {
				content: [{ type: "text", text }],
				details: { status: "proposed", id, source_id, document_id: chunk.document_id, chunk_id: chunk.chunk_id },
			};
		}
		const state = requireMnemopi(this.session);
		const { op, id, content, importance } = params;
		if (op === "update" && content === undefined && importance === undefined) {
			throw new Error("memory_edit update requires content or importance.");
		}
		const result = await state.editScopedMemory(op, id, {
			content,
			importance: importance === undefined ? undefined : Math.max(0, Math.min(1, importance)),
			replacementId: params.replacement_id,
		});
		const location = result.bank ? ` in bank ${result.bank}${result.store ? ` (${result.store})` : ""}` : "";
		let text = `Memory ${id} ${result.status}${location}.`;
		if (result.status === "not_found") text = `Memory ${id} was not found${location}.`;
		else if (result.status === "not_editable") {
			text = `Memory ${id} is a read-only fact${location}; it cannot be edited. Read it with memory://${id}.`;
		}
		return { content: [{ type: "text", text }], details: result };
	}
}
