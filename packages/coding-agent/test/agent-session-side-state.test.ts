import { beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { type StreamFn, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { type FetchImpl, type Message, type Model, type ProviderSessionState, streamSimple } from "@oh-my-pi/pi-ai";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { withEnv } from "../../ai/test/helpers";
import {
	captureFetch,
	codexResponseEvents,
	createCodexTestModel,
	createCodexTestToken,
	sseResponse,
	toSse,
} from "../../ai/test/helpers/tai5";
import { SessionManager } from "../src/session/session-manager";
import { stubTool, userMessage, useSessionHarness } from "./helpers/agent-session-8";

/** A completed Responses stream that answers "Answer". */
function response(id: string): Response {
	const message = { type: "message", id: `msg_${id}`, role: "assistant" };
	const events = [
		{ type: "response.output_item.added", item: { ...message, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", delta: "Answer" },
		{
			type: "response.output_item.done",
			item: { ...message, status: "completed", content: [{ type: "output_text", text: "Answer" }] },
		},
		{
			type: "response.completed",
			response: { id, status: "completed", usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } },
		},
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

/** The OpenAI Responses request fields these tests inspect. */
const requestBody = type({
	"input?": type({
		"type?": "string",
		"role?": "string",
		"content?": "unknown",
		"reasoning?": { effort: "string" },
	}).array(),
	"reasoning?": { "effort?": "string" },
	"tools?": type({ "strict?": "boolean" }).array(),
	"previous_response_id?": "string",
	"prompt_cache_key?": "string",
});
type RequestBody = typeof requestBody.infer;
const userContent = type({ text: "string" }).array();

/** Provider state the Responses provider keeps per session. */
type ResponsesState = ProviderSessionState & { chains: Map<string, unknown> };

/** Overrides the reply to the `n`th request (1-based); `undefined` answers with a completed stream. */
type Respond = (n: number, init?: RequestInit) => Response | undefined | Promise<Response | undefined>;

describe("one-shot side request state", () => {
	const harness = useSessionHarness();
	beforeAll(() => {
		harness.authStorage.keys.setRuntime("openai", "test-key");
	});

	/** A session whose side requests and `main` turns share one recording Responses `fetch`. */
	function rig(respond?: Respond, model = getBundledModel("openai", "gpt-5-mini"), statefulResponses = true) {
		const responsesModel = model as Model<"openai-responses">;
		const bodies: RequestBody[] = [];
		const fetch: FetchImpl = async (_url, init) => {
			bodies.push(requestBody.assert(JSON.parse(String(init?.body))));
			return (await respond?.(bodies.length, init)) ?? response(`resp_${bodies.length}`);
		};
		const streamOptions = { apiKey: "test-key", statefulResponses, fetch };
		const { session } = harness.create({
			model,
			messages: [userMessage("Main question")],
			agent: { promptCacheKey: "main-cache" },
			config: {
				sideStreamFn: (_model, context, options) =>
					streamOpenAIResponses(responsesModel, context, { ...options, ...streamOptions }),
			},
		});
		const { sessionId, providerSessionState } = session;
		const main = (messages: Message[], reasoning?: "high" | "medium") =>
			streamOpenAIResponses(
				responsesModel,
				{ systemPrompt: ["system prompt"], messages },
				{ ...streamOptions, sessionId, providerSessionState, reasoning },
			).result();
		const chains = () => (session.providerSessionState.get("openai-responses:openai") as ResponsesState).chains.size;
		return { session, bodies, main, chains };
	}

	it("releases completed one-shot histories while preserving main and reusable side response chains", async () => {
		const { session, bodies, main, chains } = rig();
		const mainQuestion = session.messages as Message[];
		const mainReply = await main(mainQuestion);
		const sideReply = await session.runEphemeralTurn({ promptText: "Side question", conversationKey: "topic" });
		expect(chains()).toBe(2);
		expect((await session.runEphemeralTurn({ promptText: "One-shot question" })).replyText).toBe("Answer");
		expect(chains()).toBe(2);
		await session.runEphemeralTurn({
			promptText: "Side follow-up",
			conversationKey: "topic",
			history: [{ ...userMessage("Side question"), attribution: "agent" }, sideReply.assistantMessage],
		});
		await main([...mainQuestion, mainReply, userMessage("Main follow-up")]);
		expect(bodies[2].previous_response_id).toBeUndefined();
		expect(bodies[2].prompt_cache_key).toBe("main-cache");
		expect(bodies[3].previous_response_id).toBe("resp_2");
		expect(bodies[4].previous_response_id).toBe("resp_1");
	});

	it("keeps an overlapping one-shot request alive when another finishes", async () => {
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const { session, chains } = rig(async n => {
			if (n > 1) return undefined;
			entered.resolve();
			await finish.promise;
		});
		const pending = session.runEphemeralTurn({ promptText: "Pending question" });
		await entered.promise;
		expect((await session.runEphemeralTurn({ promptText: "Fast question" })).replyText).toBe("Answer");
		expect(chains()).toBe(1);
		finish.resolve();
		expect((await pending).replyText).toBe("Answer");
		expect(chains()).toBe(0);
	});

	it("preserves learned strict-tool fallback across completed one-shot requests", async () => {
		const message =
			"The compiled grammar is too large. Simplify your tool schemas or reduce the number of strict tools.";
		const { session, bodies, chains } = rig(n =>
			n === 1 ? Response.json({ error: { type: "invalid_request_error", message } }, { status: 400 }) : undefined,
		);
		session.agent.setTools([
			{
				name: "lookup",
				label: "Lookup",
				description: "Look up a value",
				parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
				execute: async () => ({ content: [], details: {} }),
			},
		]);
		for (const promptText of ["First question", "Second question"]) {
			expect((await session.runEphemeralTurn({ promptText })).replyText).toBe("Answer");
		}
		expect(bodies.map(body => body.tools?.[0]?.strict)).toEqual([true, undefined, undefined]);
		expect(chains()).toBe(0);
	});

	it.each([
		["transport error", "Invalid side request"],
		["abort", /abort/i],
		["delivery error", "Delivery failed"],
	] as const)("releases one-shot history after %s", async (failure, error) => {
		const entered = Promise.withResolvers<void>();
		const abort = new AbortController();
		const { session, chains } = rig((_n, init) => {
			if (failure === "transport error") {
				return Response.json({ error: { message: "Invalid side request" } }, { status: 400 });
			}
			if (failure === "delivery error") return undefined;
			const pending = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => pending.reject(init.signal?.reason), { once: true });
			entered.resolve();
			return pending.promise;
		});
		const turn = session.runEphemeralTurn({
			promptText: "One-shot question",
			signal: abort.signal,
			onTextDelta: () => {
				if (failure === "delivery error") throw new Error("Delivery failed");
			},
		});
		if (failure === "abort") {
			await entered.promise;
			abort.abort();
		}
		await expect(turn).rejects.toThrow(error);
		expect(chains()).toBe(0);
	});

	it("replays the main conversation's effort updates on side requests and minimizes effort as one more update", async () => {
		const { session, bodies, main } = rig(undefined, getBundledModel("openai", "gpt-6-astra"), false);
		const first = userMessage("Main question");
		const firstReply = await main([first], "high");
		const second = userMessage("Follow-up");
		const history = [first, firstReply, second, await main([first, firstReply, second], "medium")];
		session.agent.replaceMessages(history);
		session.setThinkingLevel(ThinkingLevel.Medium);

		await session.runEphemeralTurn({ promptText: "Side question" });
		await session.runEphemeralTurn({ promptText: "Predict.", minimizeEffort: true });
		await main([...history, userMessage("Third")], "medium");

		// Updates and user turns, in wire order; assistant output is irrelevant here.
		const shape = (body: RequestBody | undefined) =>
			(body?.input ?? []).flatMap(item => {
				if (item.type === "configuration_update") return [`update:${item.reasoning?.effort}`];
				return item.role === "user" ? [`user:${userContent.assert(item.content)[0]?.text}`] : [];
			});
		const [, mainFollowUp, side, minimized, mainNext] = bodies;
		const prefix = shape(mainFollowUp);
		expect(prefix).toContain("update:medium");
		// Side requests keep the main request-level effort and its update, so they reuse its cached prefix.
		for (const body of [side, minimized, mainNext]) {
			expect(body?.reasoning?.effort).toBe("high");
			expect(shape(body).slice(0, prefix.length)).toEqual(prefix);
		}
		// Each side request appends its no-tools reminder, then the prompt.
		expect(shape(side).slice(prefix.length)).toEqual([expect.any(String), "user:Side question"]);
		expect(shape(minimized).slice(prefix.length)).toEqual([expect.any(String), "update:low", "user:Predict."]);
		// The minimized side request's update never reaches the main conversation.
		expect(shape(mainNext).slice(prefix.length)).toEqual(["user:Third"]);
	});

	it.each([false, true])(
		"keeps the durable BTW Codex cache prefix and isolates response history (Lite: %p)",
		async responsesLite => {
			const model = createCodexTestModel(undefined, { id: "gpt-6-astra" });
			const apiKey = createCodexTestToken();
			harness.authStorage.keys.setRuntime("openai-codex", apiKey);
			const fetch = captureFetch((_request, index) =>
				sseResponse(
					toSse(
						codexResponseEvents({
							text: `answer ${index}`,
							responseId: `resp_${index}`,
							usage: {
								input_tokens: 2048,
								output_tokens: 3,
								total_tokens: 2051,
								input_tokens_details: { cached_tokens: 1536 },
							},
						}),
					),
				),
			);
			const stream: StreamFn = (_model, context, options) =>
				streamSimple(model, context, { ...options, apiKey, fetch, preferWebsockets: false });
			const initialTool = stubTool("lookup");
			const { session, agent } = harness.create({
				model,
				tools: [initialTool, stubTool("bash")],
				agent: { getApiKey: () => apiKey, promptCacheKey: "main-cache", streamFn: stream },
				config: { sideStreamFn: stream },
			});
			const child = session.createEphemeralConversation("BTW instruction", undefined, model, {
				sessionManager: SessionManager.inMemory(harness.cwd),
				sendToMainSession: () => {},
				approveSummary: async () => false,
			});
			await child.initializeExtensionRuntime();
			const fresh = session.freshSession();
			expect(fresh?.sessionId).not.toBe(fresh?.previousSessionId);
			await withEnv({ PI_CODEX_RESPONSES_LITE: String(responsesLite) }, async () => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Main original question");
				agent.setTools([initialTool, stubTool("bash"), stubTool("extra_lookup")]);
				session.setThinkingLevel(ThinkingLevel.Medium);
				await session.prompt("Main follow-up question");
				// Only BTW has seen the new effort when the follow-up is sent.
				session.setThinkingLevel(ThinkingLevel.Low);
				try {
					expect((await child.prompt("Side question")).assistantMessage.usage.cacheRead).toBe(1536);
					await child.prompt("Side follow-up");
				} finally {
					await child.disposeExtensionRuntime();
				}
				await session.prompt("Main continues by itself");
			});
			const [, main, side, followup, mainNext] = fetch.requests;
			const sideId = side.headers.get("x-client-request-id");
			expect(sideId).not.toBe(main.headers.get("x-client-request-id"));
			expect(followup.headers.get("x-client-request-id")).toBe(sideId);
			expect(side.headers.get("session-id")).toBe(main.headers.get("session-id"));
			expect(side.body.prompt_cache_key).toBe("main-cache");
			expect(mainNext.headers.get("x-client-request-id")).toBe(main.headers.get("x-client-request-id"));
			expect(side.body.instructions).toEqual(main.body.instructions);
			expect(side.body.tools).toEqual(main.body.tools);
			expect(side.body.reasoning).toEqual(main.body.reasoning);
			expect(side.body.previous_response_id).toBeUndefined();
			const mainInput = requestBody.assert(main.body).input!;
			const sideInput = requestBody.assert(side.body).input!;
			const followUpInput = requestBody.assert(followup.body).input!;
			const controls = (input: typeof mainInput) =>
				input.filter(item => item.type === "configuration_update" || item.type === "additional_tools");
			expect(controls(mainInput).map(item => item.type)).toContain("configuration_update");
			expect(controls(mainInput).map(item => item.type)).toContain("additional_tools");
			expect(sideInput.slice(0, mainInput.length)).toEqual(mainInput);
			expect(controls(sideInput.slice(mainInput.length))).toContainEqual(
				expect.objectContaining({ type: "configuration_update", reasoning: { effort: "low" } }),
			);
			expect(JSON.stringify(sideInput.slice(mainInput.length))).toContain("Side question");
			const transmittedTools = [side.body.tools, ...sideInput.filter(item => item.type === "additional_tools")];
			expect(JSON.stringify(transmittedTools)).toContain('"name":"bash"');
			expect(JSON.stringify(transmittedTools)).not.toContain('"name":"send_to_main_session"');
			expect(followUpInput.slice(0, sideInput.length)).toEqual(sideInput);
			expect(JSON.stringify(mainNext.body.input)).not.toContain("Side question");
		},
	);

	it("cleans up a rejected stream factory without masking its error when another provider cleanup throws", async () => {
		const retained = new Set<string>();
		const { session } = harness.create({
			config: {
				sideStreamFn: async (_model, _context, options) => {
					retained.add(options!.sessionId!);
					throw new Error("Factory failed");
				},
			},
		});
		session.providerSessionState.set("throwing", {
			close() {},
			releaseSession() {
				throw new Error("Cleanup failed");
			},
		});
		session.providerSessionState.set("retaining", { close() {}, releaseSession: id => retained.delete(id) });
		await expect(session.runEphemeralTurn({ promptText: "Question" })).rejects.toThrow("Factory failed");
		expect(retained.size).toBe(0);
	});
});
