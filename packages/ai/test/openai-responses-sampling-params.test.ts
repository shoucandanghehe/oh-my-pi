import { describe, expect, it } from "bun:test";
import { streamAzureOpenAIResponses } from "@oh-my-pi/pi-ai/providers/azure-openai-responses";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { captureRequest } from "./helpers/tai4";
import { bodyFetch, responsesSse } from "./helpers/tai12";
import { testModel } from "./helpers/uai7";

const ctx: Context = { systemPrompt: ["hi"], messages: [{ role: "user", content: "ping", timestamp: 1 }] };

describe("openai-responses sampling-param gating (#5606)", () => {
	it.each([
		["openai", "gpt-5", false],
		["github-copilot", "gpt-5.6-luna", false],
		["openai", "gpt-4o-mini", true],
	] as const)("%s/%s respects model support without sending non-standard top_k", async (provider, id, supported) => {
		const model = getBundledModel(provider, id) as Model<"openai-responses">;
		const body = await captureRequest(model, ctx, { temperature: 0, topP: 0.8, topK: 40 });
		expect(body).not.toHaveProperty("top_k");
		if (supported) {
			expect(body).toMatchObject({ temperature: 0, top_p: 0.8 });
		} else {
			expect(body).not.toHaveProperty("temperature");
			expect(body).not.toHaveProperty("top_p");
		}
	});

	it("disables native reasoning with effort none when an external scratchpad replaces it", async () => {
		const body = await captureRequest(getBundledModel("openai", "gpt-5") as Model<"openai-responses">, ctx, {
			temperature: 0,
			forceReasoningOff: true,
		});
		expect(body.reasoning).toEqual({ effort: "none" });
	});
});

describe("OpenAI Responses reasoning availability", () => {
	it.each([
		["gpt-5.1", { forceReasoningOff: true }, { effort: "none" }],
		["gpt-4o-mini", {}, undefined],
	] as const)("%s honors reasoning availability over an explicit summary (%j)", async (id, options, expected) => {
		const { fetch, bodies } = bodyFetch(() => responsesSse());
		const result = await streamOpenAIResponses(getBundledModel<"openai-responses">("openai", id), ctx, {
			apiKey: "test-key",
			fetch,
			preferWebsockets: false,
			reasoningSummary: "detailed",
			...options,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(bodies).toHaveLength(1);
		expect(bodies[0].reasoning).toEqual(expected);
	});
});

describe.each(["OpenAI", "Azure"] as const)("%s Responses reasoning summaries", provider => {
	it.each([
		[{ reasoningSummary: "detailed" }, { summary: "detailed" }],
		[{ reasoningSummary: "auto" }, { summary: "auto" }],
		[{ reasoningSummary: "concise" }, { summary: "concise" }],
		[{ reasoningSummary: null }, undefined],
		[{ reasoning: "high", reasoningSummary: null }, { effort: "high" }],
		[
			{ reasoning: "high", reasoningSummary: "concise" },
			{ effort: "high", summary: "concise" },
		],
	] as const)("serializes only the requested reasoning fields for %j", async (options, expected) => {
		const { fetch, bodies } = bodyFetch(() => responsesSse());
		const request = { apiKey: "test-key", fetch, ...options };
		const stream =
			provider === "OpenAI"
				? streamOpenAIResponses(getBundledModel<"openai-responses">("openai", "gpt-5.1"), ctx, {
						...request,
						preferWebsockets: false,
					})
				: streamAzureOpenAIResponses(
						testModel({ id: "gpt-5.1", api: "azure-openai-responses", provider: "azure", reasoning: true }),
						ctx,
						{ ...request, azureBaseUrl: "https://example.openai.azure.com/openai/v1", azureApiVersion: "v1" },
					);
		expect((await stream.result()).stopReason).toBe("stop");
		expect(bodies).toHaveLength(1);
		if (expected === undefined) {
			expect(bodies[0]).not.toHaveProperty("reasoning");
		} else {
			expect(bodies[0].reasoning).toEqual(expected);
		}
	});
});
