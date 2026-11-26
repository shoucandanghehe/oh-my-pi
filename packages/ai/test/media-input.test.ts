import { describe, expect, test } from "bun:test";
import { UnsupportedMediaError } from "@oh-my-pi/pi-ai/error";
import { validateContextMedia } from "@oh-my-pi/pi-ai/media-input";
import { convertMessages as convertOpenAIChatMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { stream, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { InputModality, KnownApi, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { bodyFetch, chatSse, recordingFetch, responsesSse, sseResponse } from "./helpers/tai12";
import { testModel } from "./helpers/uai7";

function model<TApi extends KnownApi>(
	api: TApi,
	input: readonly InputModality[] = ["text", "image", "audio", "video"],
) {
	return buildModel({
		id: `${api}-test`,
		name: api,
		api,
		provider: "test",
		baseUrl: "https://example.test",
		reasoning: false,
		input: [...input],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
	} as ModelSpec<TApi>);
}

const wav = { type: "audio" as const, data: "UklGRg==", mimeType: "audio/wav" };
const userWav: Context = {
	messages: [
		{ role: "user", content: [{ type: "text", text: "before" }, wav, { type: "text", text: "after" }], timestamp: 1 },
	],
};

describe("media request preflight", () => {
	test("throws structured route-qualified error before credentials or fetch", () => {
		let credentialCalls = 0;
		let fetchCalls = 0;
		const context: Context = {
			messages: [{ role: "user", content: [{ type: "video", data: "AAAA", mimeType: "video/mp4" }], timestamp: 1 }],
		};
		expect(() =>
			streamSimple(model("anthropic-messages"), context, {
				apiKey: async () => {
					credentialCalls++;
					return "secret";
				},
				fetch: async () => {
					fetchCalls++;
					return new Response();
				},
			}),
		).toThrow(UnsupportedMediaError);
		expect(credentialCalls).toBe(0);
		expect(fetchCalls).toBe(0);
		try {
			validateContextMedia(model("anthropic-messages"), context);
		} catch (error) {
			expect(error).toMatchObject({
				provider: "test",
				wireModel: "anthropic-messages-test",
				mediaType: "video",
				mimeType: "video/mp4",
				position: { kind: "message", messageIndex: 0, contentIndex: 0, role: "user" },
			});
		}
	});

	for (const api of [
		"openai-responses",
		"openai-codex-responses",
		"azure-openai-responses",
		"openrouter",
		"apple-foundation-models",
	] as const) {
		test(`${api} rejects undeclared or unsupported audio before credentials or fetch`, () => {
			const unsupported = api === "openrouter" || api === "apple-foundation-models";
			let credentialCalls = 0;
			let fetchCalls = 0;
			let failure: unknown;
			try {
				streamSimple(model(api, unsupported ? undefined : ["text", "image"]), userWav, {
					apiKey: async () => {
						credentialCalls++;
						return "secret";
					},
					fetch: async () => {
						fetchCalls++;
						return new Response();
					},
				});
			} catch (error) {
				failure = error;
			}
			expect(failure).toBeInstanceOf(UnsupportedMediaError);
			expect(failure).toMatchObject({
				provider: "test",
				wireModel: `${api}-test`,
				mediaType: "audio",
				mimeType: "audio/wav",
				position: { kind: "message", messageIndex: 0, contentIndex: 1, role: "user" },
				supportedForms: unsupported
					? []
					: expect.arrayContaining([expect.objectContaining({ wireShape: "audio_url" })]),
			});
			expect(credentialCalls).toBe(0);
			expect(fetchCalls).toBe(0);
		});
	}

	test("uses toolResultInput independently from user input", () => {
		expect(() => validateContextMedia(model("openai-completions"), userWav)).not.toThrow();
		const tool: Context = {
			messages: [
				{
					role: "toolResult",
					toolCallId: "call_1",
					toolName: "record",
					content: [wav],
					isError: false,
					timestamp: 1,
				},
			],
		};
		expect(() => validateContextMedia({ ...model("openai-completions"), toolResultInput: ["text"] }, tool)).toThrow(
			UnsupportedMediaError,
		);
		expect(() => validateContextMedia(model("openai-responses"), tool)).not.toThrow();
		expect(() => validateContextMedia({ ...model("openai-responses"), toolResultInput: ["text"] }, tool)).toThrow(
			UnsupportedMediaError,
		);
	});

	test("rejects unsupported MIME even when the modality is effective", () => {
		const context: Context = {
			messages: [{ role: "user", content: [{ type: "audio", data: "T2dn", mimeType: "audio/ogg" }], timestamp: 1 }],
		};
		try {
			validateContextMedia(model("openai-completions"), context);
			throw new Error("expected preflight failure");
		} catch (error) {
			expect(error).toBeInstanceOf(UnsupportedMediaError);
			expect((error as UnsupportedMediaError).supportedForms.flatMap(form => form.mimeTypes)).toEqual([
				"audio/wav",
				"audio/x-wav",
				"audio/wave",
				"audio/mpeg",
				"audio/mp3",
			]);
		}
	});
});

describe("Chat audio effort routing", () => {
	function family(audioRoute: "off" | "high", requiresEffort = false) {
		return testModel({
			id: "family",
			api: "openai-completions",
			provider: "test",
			baseUrl: "https://example.test",
			compat: { thinkingFormat: "openai" },
			requestModelId: "family-high",
			reasoning: true,
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.High],
				requiresEffort,
				effortRouting: { off: "family-off", low: "family-low", high: "family-high" },
			},
			vendorInputByWireModel: {
				"family-off": audioRoute === "off" ? ["text", "audio"] : ["text"],
				"family-low": ["text"],
				"family-high": audioRoute === "high" ? ["text", "audio"] : ["text"],
			},
		});
	}

	test.each(["disableReasoning", "forceReasoningOff"] as const)(
		"%s overrides high for preflight and the outgoing WAV request",
		async flag => {
			const { fetch, bodies } = bodyFetch(() => chatSse());
			const options = { apiKey: "test", fetch, reasoning: Effort.High, [flag]: true };
			await streamSimple(family("off"), userWav, options).result();
			await stream(family("off"), userWav, options).result();
			expect(bodies.map(body => body.model)).toEqual(["family-off", "family-off"]);
			for (const body of bodies) {
				expect(body.messages).toMatchObject([
					{
						role: "user",
						content: [
							{ type: "text" },
							{ type: "input_audio", input_audio: { data: wav.data, format: "wav" } },
							{ type: "text" },
						],
					},
				]);
			}
			expect(() => streamSimple(family("high"), userWav, options)).toThrow(/family-off.*audio/);
			expect(bodies).toHaveLength(2);
		},
	);

	test("validates Chat aliases against the same member that receives the audio", async () => {
		const base = family("off");
		const routed = {
			...base,
			requestModelId: "family-off",
			compat: { ...base.compat, reasoningEffortMap: { minimal: "low" } },
			thinking: { ...base.thinking!, effortMap: { xhigh: "high" } },
			vendorInputByWireModel: {
				"family-low": ["text", "audio"] as const,
				"family-high": ["text"] as const,
			},
		};
		const { fetch, bodies } = bodyFetch(() => chatSse());
		const options = { apiKey: "test", fetch, reasoning: Effort.Minimal };
		await streamSimple(routed, userWav, options).result();
		await stream(routed, userWav, options).result();
		expect(bodies.map(body => body.model)).toEqual(["family-low", "family-low"]);
		expect(() => streamSimple(routed, userWav, { ...options, reasoning: Effort.XHigh })).toThrow(
			/family-high.*audio/,
		);
	});

	test("respects optional off, requested high and a non-minimum mandatory default", async () => {
		const { fetch, bodies } = bodyFetch(() => chatSse());
		const options = { apiKey: "test", fetch, reasoning: Effort.High };
		expect(() => streamSimple(family("off"), userWav, options)).toThrow(/family-high.*audio/);
		await streamSimple(family("off"), userWav, { apiKey: "test", fetch }).result();
		await streamSimple(family("high"), userWav, options).result();
		await streamSimple(family("high", true), userWav, { ...options, disableReasoning: true }).result();
		expect(bodies.map(body => body.model)).toEqual(["family-off", "family-high", "family-high"]);
	});
});

describe("OpenAI audio wire placement", () => {
	test.each([
		{ mimeType: "audio/wav", data: "UklGRg==", format: "wav" },
		{ mimeType: "audio/mpeg", data: "SUQz", format: "mp3" },
	])("Chat Completions serializes $mimeType as input_audio", ({ mimeType, data, format }) => {
		const context: Context = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "before" },
						{ type: "audio", data, mimeType },
						{ type: "text", text: "after" },
					],
					timestamp: 1,
				},
			],
		};
		const built = validateContextMedia(model("openai-completions"), context);
		expect(convertOpenAIChatMessages(built, context, built.compat)).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: "before" },
					{ type: "input_audio", input_audio: { data, format } },
					{ type: "text", text: "after" },
				],
			},
		]);
	});

	test("Chat falls back for local attachments without treating a video handle as inline bytes", () => {
		const context: Context = {
			messages: [
				{
					role: "user",
					content: [
						{ ...wav, sourcePath: "clip.wav" },
						{
							type: "video",
							videoId: "v1",
							sourcePath: "clip.mp4",
							mimeType: "video/mp4",
							preview: { type: "image", data: "cG5n", mimeType: "image/png" },
						},
						{ type: "video", data: "bXA0", mimeType: "video/mp4" },
					],
					timestamp: 1,
				},
			],
		};
		const built = validateContextMedia(model("openai-completions", ["text", "image", "video"]), context);
		expect(convertOpenAIChatMessages(built, context, built.compat)).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: "[audio omitted: model does not support audio]" },
					{ type: "image_url", image_url: { url: "data:image/png;base64,cG5n" } },
					{ type: "video_url", video_url: { url: "data:video/mp4;base64,bXA0" } },
				],
			},
		]);
	});

	test("Responses keeps the selected member and the original audio position across both preflights", async () => {
		const routed = testModel({
			id: "family",
			api: "openai-responses",
			provider: "test",
			baseUrl: "https://example.test",
			reasoning: true,
			thinking: {
				mode: "effort",
				efforts: [Effort.High],
				effortRouting: { off: "family-off", high: "family-high" },
			},
			vendorInputByWireModel: { "family-off": ["text"], "family-high": ["text", "audio"] },
		});
		const { fetch, bodies } = bodyFetch(() => responsesSse());
		const options = { apiKey: "test", fetch, preferWebsockets: false, reasoning: Effort.High };
		expect(() => streamSimple(routed, userWav, { ...options, disableReasoning: true })).toThrow(/family-off.*audio/);
		await streamSimple(routed, userWav, options).result();
		expect(bodies).toMatchObject([
			{
				model: "family-high",
				input: [
					{
						role: "user",
						content: [
							{ type: "input_text", text: "before" },
							{ type: "input_audio", audio_url: `data:audio/wav;base64,${wav.data}` },
							{ type: "input_text", text: "after" },
						],
					},
				],
			},
		]);
	});
});

describe("Gemini audio/video wire placement", () => {
	for (const api of ["google-generative-ai", "google-vertex"] as const) {
		test(`${api} sends ordered inlineData to the selected effort member`, async () => {
			const routed = testModel({
				id: "family",
				api,
				provider: "test",
				baseUrl: "https://example.test",
				reasoning: true,
				thinking: {
					mode: "google-level",
					efforts: [Effort.High],
					effortRouting: { off: "family-off", high: "family-high" },
				},
				vendorInputByWireModel: {
					"family-off": ["text"],
					"family-high": ["text", "audio", "video"],
				},
			});
			const context: Context = {
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "before" },
							wav,
							{ type: "video", data: "AAAA", mimeType: "video/mp4" },
							{ type: "text", text: "after" },
						],
						timestamp: 1,
					},
				],
			};
			const { fetch, urls, inits } = recordingFetch(() =>
				sseResponse([
					{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] },
				]),
			);
			const options = { apiKey: "test", fetch, reasoning: Effort.High };
			expect(() => streamSimple(routed, context, { ...options, disableReasoning: true })).toThrow(
				/family-off.*audio/,
			);
			await streamSimple(routed, context, options).result();
			expect(urls).toEqual([expect.stringContaining("/models/family-high:streamGenerateContent")]);
			expect(JSON.parse(String(inits[0]?.body)).contents).toEqual([
				{
					role: "user",
					parts: [
						{ text: "before" },
						{ inlineData: { mimeType: "audio/wav", data: "UklGRg==" } },
						{ inlineData: { mimeType: "video/mp4", data: "AAAA" } },
						{ text: "after" },
					],
				},
			]);
		});
	}
});
