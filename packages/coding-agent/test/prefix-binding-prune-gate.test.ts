import { afterEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { SUPERSEDED_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { AssistantMessage, Context, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

import { createPrefixBindingModel, createUnboundModel } from "./helpers/Ucodingagen19";

const OLD_RESULT = "old file contents\n".repeat(100);
const NEW_RESULT = "new file contents\n".repeat(100);

function createGpt62Model(api: "openai-codex-responses" | "openai-responses" = "openai-codex-responses"): Model {
	return buildModel({
		id: "gpt-6.2-sol",
		name: "GPT-6.2 Sol",
		api,
		provider: api === "openai-codex-responses" ? "openai-codex" : "openai",
		baseUrl: api === "openai-codex-responses" ? "https://chatgpt.com/backend-api" : "https://example.invalid",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
	});
}

function usage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistant(model: Model, content: AssistantMessage["content"], timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: usage(),
		timestamp,
	};
}

function toolResult(toolCallId: string, text: string, timestamp: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp,
	};
}

function newSession(model: Model, now = Date.now()): AgentSession {
	const sessionManager = SessionManager.inMemory();
	sessionManager.appendMessage({ role: "user", content: "Read the file twice.", timestamp: now - 500 });
	for (const [label, text, timestamp] of [
		["old", OLD_RESULT, now - 400],
		["new", NEW_RESULT, now - 300],
	] as const) {
		const id = `read-${label}`;
		sessionManager.appendMessage(
			assistant(model, [{ type: "toolCall", id, name: "read", arguments: { path: "src/foo.ts" } }], timestamp),
		);
		sessionManager.appendMessage(toolResult(id, text, timestamp + 50));
	}
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: createMockModel({ responses: [{ content: ["Done."] }] }).stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"compaction.dropUseless": false,
			"compaction.supersedeReads": true,
		}),
		modelRegistry: { getApiKey: async () => "test-key" } as never,
	});
	session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
	return session;
}

async function runMaintenance(session: AgentSession): Promise<void> {
	const model = session.model;
	if (!model) throw new Error("Expected an active model");
	const finalAssistant = assistant(model, [{ type: "text", text: "Done." }], Date.now());
	session.agent.emitExternalEvent({ type: "message_end", message: finalAssistant });
	session.agent.emitExternalEvent({ type: "agent_end", messages: [finalAssistant] });
	await session.waitForIdle();
}

function oldResultText(session: AgentSession): string {
	const message = session.agent.state.messages.find(
		(candidate): candidate is ToolResultMessage =>
			candidate.role === "toolResult" && candidate.toolCallId === "read-old",
	);
	if (!message) throw new Error("Expected the old read result");
	const text = message.content.find(block => block.type === "text");
	if (text?.type !== "text") throw new Error("Expected text in the old read result");
	return text.text;
}

describe("prefix-bound stale-result pruning", () => {
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
	});

	it.each([
		["Claude Fable 5.1", createPrefixBindingModel, OLD_RESULT],
		["GPT-6.2 Sol (Codex)", createGpt62Model, OLD_RESULT],
		["GPT-6.2 Sol (Responses)", () => createGpt62Model("openai-responses"), OLD_RESULT],
		["unbound control", createUnboundModel, SUPERSEDED_NOTICE],
	] as const)("prunes a superseded read only without prefix binding (%s)", async (_name, createModel, expected) => {
		const session = newSession(createModel());
		sessions.push(session);
		await runMaintenance(session);
		expect(oldResultText(session)).toBe(expected);
	});
	it("keeps a superseded read when an idle GPT-6.2 session resumes after an error", async () => {
		const now = Date.now() - 2 * 60 * 60 * 1000;
		const model = createGpt62Model("openai-responses");
		const session = newSession(model, now);
		sessions.push(session);
		const failure: AssistantMessage = {
			...assistant(model, [], now),
			stopReason: "error",
			errorMessage: "Interrupted",
		};
		session.sessionManager.appendMessage(failure);
		session.agent.appendMessage(failure);
		await session.prompt("Continue");
		expect(session.agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: "Done." }],
		});
		expect(oldResultText(session)).toBe(OLD_RESULT);
	});
});

// The prefix-binding class rule is scoped to the OpenAI Responses APIs ("on-api"),
// so a Bedrock-hosted GPT-6.2 row must never pick the flag up: the Converse
// provider only sends `thinking.block_binding` + the `anthropic_beta` header when
// `thinking.prefixBinding` and `compat.supportsThinkingBindingControls` agree
// (packages/ai/src/providers/amazon-bedrock.ts), and Bedrock rejects both.
describe("bedrock keeps the api-scoped prefix-binding flag off the wire", () => {
	function bedrockGpt62(): Model<"bedrock-converse-stream"> {
		return buildModel({
			id: "global.openai.gpt-6.2-sol",
			name: "GPT-6.2 Sol",
			api: "bedrock-converse-stream",
			provider: "amazon-bedrock",
			baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 272_000,
			maxTokens: 128_000,
		});
	}

	function bedrockPayload(model: Model<"bedrock-converse-stream">): Promise<unknown> {
		const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		const { promise, resolve } = Promise.withResolvers<unknown>();
		void streamSimple(model, context, {
			providerOptions: { bearerToken: "test-token" },
			reasoning: Effort.Max,
			maxTokens: 16,
			fetch: async () =>
				new Response(new Uint8Array(), {
					status: 200,
					headers: { "content-type": "application/vnd.amazon.eventstream" },
				}),
			onPayload: payload => resolve(payload),
		});
		return promise;
	}

	it("sends global.openai.gpt-6.2-sol on bedrock-converse-stream without thinking.block_binding or anthropic_beta", async () => {
		const model = bedrockGpt62();
		expect(model.thinking?.prefixBinding).toBeFalsy();

		const payload = (await bedrockPayload(model)) as {
			additionalModelRequestFields?: Record<string, unknown>;
		};
		expect(payload.additionalModelRequestFields).not.toHaveProperty(["thinking", "block_binding"]);
		expect(payload.additionalModelRequestFields).not.toHaveProperty("anthropic_beta");
	});

	it("still binds the prefix for the same row on openai-responses", () => {
		const model = buildModel({
			id: "gpt-6.2-sol",
			name: "GPT-6.2 Sol",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 272_000,
			maxTokens: 128_000,
		});
		expect(model.thinking?.prefixBinding).toBe(true);
	});
});
