import { beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { type StreamFn, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import {
	type FetchImpl,
	type Message,
	type Model,
	type ProviderInputTransformation,
	type ProviderSessionState,
	streamSimple,
} from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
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
import { LeanSessionKit } from "./helpers/sdk-lean-session";

/** A completed Responses stream that answers `text`. */
function response(id: string, inputTransformations?: ProviderInputTransformation[], text = "Answer"): Response {
	const message = { type: "message", id: `msg_${id}`, role: "assistant" };
	const events = [
		{ type: "response.output_item.added", item: { ...message, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", delta: text },
		{
			type: "response.output_item.done",
			item: { ...message, status: "completed", content: [{ type: "output_text", text }] },
		},
		{
			type: "response.completed",
			response: {
				id,
				status: "completed",
				usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
				input_transformations: inputTransformations,
			},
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

it.each([
	[ThinkingLevel.Persistent, false],
	// A `context` handler makes the extension runner clone the history it hands back.
	[ThinkingLevel.Persistent, true],
	[ThinkingLevel.Max, false],
] as const)(
	"keeps the Codex main input prefix on composer predictions at %s effort (context handler: %p)",
	async (thinkingLevel, contextHandler) => {
		const bodies: RequestBody[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (new URL(request.url).pathname !== "/codex/responses") return new Response(null, { status: 404 });
				bodies.push(requestBody.assert(await request.json()));
				return response(`resp_${bodies.length}`);
			},
		});
		await using kit = new LeanSessionKit("pi-codex-side-", { keys: ["openai-codex"] });
		const session = await kit.start({
			model: { ...getBundledModel("openai-codex", "gpt-6.3-astra"), baseUrl: server.url.href },
			settings: Settings.isolated({ "providers.openaiWebsockets": "off" }),
			thinkingLevel,
			cacheWarming: "off",
			extensions: contextHandler ? [api => api.on("context", () => undefined)] : [],
		});
		await session.agent.prompt("What is the first step?");
		await session.agent.prompt("What is next?");
		const promptText = "Predict the user's next message.";
		await session.runEphemeralTurn({ promptText, minimizeEffort: true });
		await session.agent.prompt("What is the last step?");

		expect(bodies).toHaveLength(4);
		const [, main, prediction, next] = bodies;
		const prefix = main!.input!;
		const text = (input: NonNullable<RequestBody["input"]>, role: string) =>
			input
				.filter(item => item.role === role)
				.flatMap(item => userContent.assert(item.content).map(part => part.text));
		const persistent = thinkingLevel === ThinkingLevel.Persistent;
		expect(text(prefix, "developer").some(part => part.includes("Task deadline:"))).toBe(persistent);
		const mismatch = prefix.findIndex((item, index) => !Bun.deepEquals(item, prediction!.input![index]));
		expect(mismatch === -1 ? prefix.length : mismatch).toBe(prefix.length);
		expect(next!.input!.slice(0, prefix.length)).toEqual(prefix);
		const suffix = prediction!.input!.slice(prefix.length);
		expect(text(suffix, "user")).toContain(promptText);
		const disabled = /Persistent mode is disabled/;
		expect(text(suffix, "developer").filter(part => disabled.test(part))).toHaveLength(persistent ? 1 : 0);
		expect(text(next!.input!, "developer").some(part => disabled.test(part))).toBe(false);
	},
);

it("keeps Persistent controls on the frozen BTW prefix when Main moves on", async () => {
	const bodies: RequestBody[] = [];
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname !== "/codex/responses") return new Response(null, { status: 404 });
			bodies.push(requestBody.assert(await request.json()));
			return response(`resp_${bodies.length}`);
		},
	});
	await using kit = new LeanSessionKit("pi-codex-btw-", { keys: ["openai-codex"] });
	const session = await kit.start({
		model: { ...getBundledModel("openai-codex", "gpt-6.3-astra"), baseUrl: server.url.href },
		settings: Settings.isolated({ "providers.openaiWebsockets": "off" }),
		thinkingLevel: ThinkingLevel.Persistent,
		cacheWarming: "off",
	});
	await session.agent.prompt("First step?");
	await session.agent.prompt("Second step?");
	const child = session.createEphemeralConversation("Side topic", undefined, session.model, {
		sessionManager: SessionManager.inMemory(kit.dir.path()),
	});
	try {
		await child.prompt("Side question");
		await session.agent.prompt("Main moves on");
		await child.prompt("Side follow-up");
	} finally {
		await child.disposeExtensionRuntime();
	}
	const [, main, side, next, followup] = bodies;
	const prefix = main!.input!;
	expect(JSON.stringify(prefix)).toContain("Task deadline:");
	expect(side!.input!.slice(0, prefix.length)).toEqual(prefix);
	expect(JSON.stringify(side!.input!.slice(prefix.length))).toContain("Persistent mode is disabled");
	expect(JSON.stringify(next!.input)).not.toContain("Persistent mode is disabled");
	expect(followup!.input!.slice(0, side!.input!.length)).toEqual(side!.input!);
	expect(JSON.stringify(followup!.input)).not.toContain("Main moves on");
});

it("sends composer predictions the main loop's forced-off reasoning under external thinking", async () => {
	const bodies: RequestBody[] = [];
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname !== "/codex/responses") return new Response(null, { status: 404 });
			bodies.push(requestBody.assert(await request.json()));
			return response(`resp_${bodies.length}`);
		},
	});
	await using kit = new LeanSessionKit("pi-codex-side-think-", { keys: ["openai-codex"] });
	const session = await kit.start({
		model: { ...getBundledModel("openai-codex", "gpt-6.3-astra"), baseUrl: server.url.href },
		settings: Settings.isolated({ "providers.openaiWebsockets": "off", externalThinking: true }),
		thinkingLevel: ThinkingLevel.High,
		cacheWarming: "off",
	});
	await session.agent.prompt("What is the first step?");
	await session.runEphemeralTurn({ promptText: "Predict the user's next message.", minimizeEffort: true });

	expect(bodies).toHaveLength(2);
	const [main, prediction] = bodies;
	expect(main!.reasoning?.effort).not.toBe("high");
	expect(prediction!.reasoning).toEqual(main!.reasoning);
	expect(prediction!.input!.slice(0, main!.input!.length)).toEqual(main!.input!);
});

/** A Codex endpoint that records request bodies; `reply` sees each request's 1-based count and may name its answer. */
function codexServer(reply?: (count: number) => string | void) {
	const bodies: RequestBody[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname !== "/codex/responses") return new Response(null, { status: 404 });
			bodies.push(requestBody.assert(await request.json()));
			return response(`resp_${bodies.length}`, undefined, reply?.(bodies.length) || undefined);
		},
	});
	return { bodies, href: server.url.href, [Symbol.dispose]: () => void server.stop(true) };
}

it.each([ThinkingLevel.Persistent, ThinkingLevel.Max] as const)(
	"keeps the Codex main input prefix and reasoning on handoff at %s effort",
	async thinkingLevel => {
		using server = codexServer(count => (count === 3 ? "## Goal\nContinue from here" : undefined));
		await using kit = new LeanSessionKit("pi-codex-side-handoff-", { keys: ["openai-codex"] });
		const session = await kit.start({
			model: { ...getBundledModel("openai-codex", "gpt-6.3-astra"), baseUrl: server.href },
			// Nothing is kept verbatim, so two short turns are enough to hand off.
			settings: Settings.isolated({ "providers.openaiWebsockets": "off", "compaction.keepRecentTokens": 1 }),
			thinkingLevel,
			cacheWarming: "off",
		});
		await session.sendUserMessage("What is the first step?");
		await session.sendUserMessage("What is next?");
		await session.compact(undefined, { mode: "handoff" });

		const [, main, handoff] = server.bodies;
		const prefix = main!.input!;
		const mismatch = prefix.findIndex((item, index) => !Bun.deepEquals(item, handoff!.input![index]));
		expect(mismatch === -1 ? prefix.length : mismatch).toBe(prefix.length);
		expect(handoff!.reasoning).toEqual(main!.reasoning);
		expect(handoff!.prompt_cache_key).toBe(main!.prompt_cache_key!);
	},
);

it("keeps the Codex main input prefix on the auto-learn capture", async () => {
	// The capture runs in the background after the primary turn ends.
	const captured = Promise.withResolvers<void>();
	using server = codexServer(count => {
		if (count === 2) captured.resolve();
	});
	await using kit = new LeanSessionKit("pi-codex-side-autolearn-", { keys: ["openai-codex"] });
	const session = await kit.start({
		model: { ...getBundledModel("openai-codex", "gpt-6.3-astra"), baseUrl: server.href },
		settings: Settings.isolated({
			"providers.openaiWebsockets": "off",
			"compaction.enabled": false,
			"autolearn.enabled": true,
			"autolearn.autoContinue": true,
			"autolearn.minToolCalls": 0,
		}),
		thinkingLevel: ThinkingLevel.Persistent,
		cacheWarming: "off",
	});
	await session.sendUserMessage("What is the first step?");
	await captured.promise;

	const [main, capture] = server.bodies;
	const prefix = main!.input!;
	const mismatch = prefix.findIndex((item, index) => !Bun.deepEquals(item, capture!.input![index]));
	expect(mismatch === -1 ? prefix.length : mismatch).toBe(prefix.length);
	expect(capture!.input!.length).toBeGreaterThan(prefix.length);
	expect(capture!.reasoning).toEqual(main!.reasoning);
	expect(capture!.prompt_cache_key).toBe(main!.prompt_cache_key!);
});

/** The Anthropic Messages request fields a prompt cache prefix is made of. */
const anthropicBody = type({
	"system?": "unknown",
	"tools?": "unknown",
	"thinking?": "unknown",
	"tool_choice?": "unknown",
	messages: "unknown[]",
});

/** A completed Anthropic Messages stream that answers "Answer". */
function anthropicResponse(id: string): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id,
				type: "message",
				role: "assistant",
				model: "claude-sonnet-4-5",
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 5, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Answer" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

it("keeps the Anthropic main prefix and thinking parameters on composer predictions", async () => {
	const bodies: (typeof anthropicBody.infer)[] = [];
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (!new URL(request.url).pathname.endsWith("/v1/messages")) return new Response(null, { status: 404 });
			bodies.push(anthropicBody.assert(await request.json()));
			return anthropicResponse(`msg_${bodies.length}`);
		},
	});
	await using kit = new LeanSessionKit("pi-anthropic-side-", { keys: ["anthropic"] });
	const session = await kit.start({
		// A budget-thinking model: a changed budget or a dropped `thinking` block invalidates the cached messages.
		model: { ...getBundledModel("anthropic", "claude-sonnet-4-5"), baseUrl: server.url.href },
		thinkingLevel: ThinkingLevel.High,
		cacheWarming: "off",
	});
	await session.agent.prompt("What is the first step?");
	await session.agent.prompt("What is next?");
	const promptText = "Predict the user's next message.";
	await session.runEphemeralTurn({ promptText, minimizeEffort: true });

	expect(bodies).toHaveLength(3);
	// Cache breakpoints move with the request's tail; what is left is the bytes the cache is keyed on.
	const [, main, prediction] = bodies.map(body =>
		anthropicBody.assert(
			JSON.parse(JSON.stringify(body, (key, entry) => (key === "cache_control" ? undefined : entry))),
		),
	);
	expect(main!.thinking).toBeDefined();
	expect(prediction!.thinking).toEqual(main!.thinking);
	expect(prediction!.tool_choice).toEqual(main!.tool_choice);
	expect(prediction!.system).toEqual(main!.system);
	expect(prediction!.tools).toEqual(main!.tools);
	expect(prediction!.messages.slice(0, main!.messages.length)).toEqual(main!.messages);
	expect(JSON.stringify(prediction!.messages.slice(main!.messages.length))).toContain(promptText);
});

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

	it("attributes an ephemeral provider warning to the child session, not the caller", async () => {
		const { session: parent } = harness.create();
		const removed = { type: "remove", id: "rs_completion_probe", reason: "prefix_mismatch" };
		const { session: child } = rig(() => response("resp_probe", [removed]));
		const warnings: logger.LogEvent[] = [];
		const unregister = logger.registerLogSink(event => {
			if (event.level === "warn" && event.context?.firstItemId === removed.id) warnings.push(event);
		});
		try {
			await logger.withContext({ sessionId: parent.sessionId }, () =>
				child.runEphemeralTurn({ promptText: "How far along is the task?", purpose: "task-completion-probe" }),
			);
		} finally {
			unregister();
		}
		expect(warnings).toMatchObject([
			{ context: { sessionId: child.sessionId, countsByReason: { prefix_mismatch: 1 } } },
		]);
	});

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
		// Out-of-band tools reach the wire at the next fold; the empty transcript allows one now.
		await session.proposeHeadRefresh();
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
			const { session } = harness.create({
				model,
				tools: [stubTool("lookup"), stubTool("bash"), stubTool("extra_lookup")],
				agent: { getApiKey: () => apiKey, promptCacheKey: "main-cache", streamFn: stream },
				config: { sideStreamFn: stream },
			});
			await session.setActiveToolPresentation(["lookup", "bash"], []);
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
				await session.setActiveToolPresentation(["lookup", "bash", "extra_lookup"], []);
				session.setThinkingLevel(ThinkingLevel.Medium);
				await session.prompt("Main follow-up question");
				// Neither the draft's initial roster nor Main's unsent changes match the last request.
				await session.setActiveToolPresentation(["lookup", "bash"], []);
				// Only BTW has seen the new effort when the follow-up is sent.
				session.setThinkingLevel(ThinkingLevel.Low);
				try {
					expect((await child.prompt("Side question")).assistantMessage.usage.cacheRead).toBe(1536);
					expect(child.getTool("extra_lookup")).toBeUndefined();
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
			expect(JSON.stringify(transmittedTools)).toContain('"name":"extra_lookup"');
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
