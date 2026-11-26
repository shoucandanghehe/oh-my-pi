import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	BUILTIN_MEDIA_POLICIES,
	findSupportedMediaForm,
	resolveModelRoute,
} from "@oh-my-pi/pi-catalog/media-capabilities";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import type { InputModality, KnownApi, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { spec, withTempDir } from "./helpers/ucatalog2";

const APIS = [
	"openai-completions",
	"openai-responses",
	"openrouter",
	"openai-codex-responses",
	"azure-openai-responses",
	"anthropic-messages",
	"apple-foundation-models",
	"bedrock-converse-stream",
	"google-generative-ai",
	"google-interactions",
	"antigravity-acp",
	"google-vertex",
	"ollama-chat",
	"cursor-agent",
	"gitlab-duo-agent",
	"devin-agent",
	"kiro-api",
] as const satisfies readonly KnownApi[];

type Expected = readonly [user: readonly InputModality[], tools: readonly InputModality[]];
const EXPECTED: Record<KnownApi, Expected> = {
	"openai-completions": [
		["text", "image", "audio", "video"],
		["text", "image", "audio", "video"],
	],
	"openai-responses": [
		["text", "image", "audio"],
		["text", "image", "audio"],
	],
	openrouter: [
		["text", "image"],
		["text", "image"],
	],
	"openai-codex-responses": [
		["text", "image", "audio"],
		["text", "image", "audio"],
	],
	"azure-openai-responses": [
		["text", "image", "audio"],
		["text", "image", "audio"],
	],
	"anthropic-messages": [
		["text", "image"],
		["text", "image"],
	],
	"apple-foundation-models": [
		["text", "image"],
		["text", "image"],
	],
	"bedrock-converse-stream": [
		["text", "image"],
		["text", "image"],
	],
	"google-generative-ai": [
		["text", "image", "audio", "video"],
		["text", "image", "audio", "video"],
	],
	"google-interactions": [
		["text", "image", "audio", "video"],
		["text", "image", "audio", "video"],
	],
	"antigravity-acp": [
		["text", "image"],
		["text", "image"],
	],
	"google-vertex": [
		["text", "image", "audio", "video"],
		["text", "image", "audio", "video"],
	],
	"ollama-chat": [
		["text", "image"],
		["text", "image"],
	],
	"cursor-agent": [
		["text", "image"],
		["text", "image"],
	],
	"gitlab-duo-agent": [
		["text", "image"],
		["text", "image"],
	],
	"devin-agent": [
		["text", "image"],
		["text", "image"],
	],
	"kiro-api": [
		["text", "image"],
		["text", "image"],
	],
};

function model(api: KnownApi, extra: Partial<ModelSpec> = {}) {
	return buildModel({
		id: `${api}-model`,
		name: api,
		api,
		provider: "test",
		baseUrl: "https://example.test",
		reasoning: false,
		input: ["text", "image", "audio", "video"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
		...extra,
	} as ModelSpec);
}

describe("route-resolved media capability policy", () => {
	test("preserves vendor evidence while restricting each API to its implemented media encoders", () => {
		expect(Object.keys(BUILTIN_MEDIA_POLICIES).sort()).toEqual([...APIS].sort());
		for (const api of APIS) {
			const built = model(api);
			expect(built.vendorInput, api).toEqual(["text", "image", "audio", "video"]);
			expect(built.input, `${api} user`).toEqual([...EXPECTED[api][0]]);
			expect(built.toolResultInput ?? [], `${api} tools`).toEqual([...EXPECTED[api][1]]);
		}
	});

	test("a discovery reference can replace default vendor evidence without losing another wire route", () => {
		const built = model("openai-responses", {
			vendorInputByWireModel: { sibling: ["text", "video"] },
		});
		const reference = toModelSpec(built);
		// A new transport can use vendor media the old one could not send.
		const rerouted = buildModel({ ...reference, api: "openai-completions" });
		expect(rerouted.input).toEqual(["text", "image", "audio", "video"]);
		expect(toPiNativeModelSpec(built).input).toEqual(["text", "image", "audio"]);

		const refreshed = buildModel({ ...reference, input: ["text"] });
		expect(refreshed.vendorInput).toEqual(["text"]);
		expect(resolveModelRoute(refreshed, undefined, "sibling").vendorInput).toEqual(["text", "video"]);
	});

	test("authoritative refresh replaces stale wire evidence and keeps siblings only on the same endpoint", async () => {
		const bundled = spec("openai-completions", "custom", "family", {
			baseUrl: "https://first.test",
			input: ["text", "audio"],
			vendorInputByWireModel: { family: ["text", "audio"], sibling: ["text", "video"] },
		});
		await withTempDir(async dir => {
			for (const sameEndpoint of [true, false]) {
				const live = spec("openai-completions", "custom", "family", {
					baseUrl: sameEndpoint ? bundled.baseUrl : "https://second.test",
				});
				let fetches = 0;
				const options = {
					providerId: "custom",
					staticModels: [bundled],
					cacheDbPath: `${dir}/${sameEndpoint}.db`,
					dynamicInputAuthoritative: true,
					fetchDynamicModels: async () => {
						fetches++;
						return [live];
					},
				};
				await resolveProviderModels(options, "online");
				const { models } = await resolveProviderModels(options, "online-if-uncached");
				expect(fetches).toBe(1);
				expect(resolveModelRoute(models[0]).input).toEqual(["text"]);
				expect(resolveModelRoute(models[0], undefined, "sibling").input).toEqual(
					sameEndpoint ? ["text", "video"] : ["text"],
				);
			}
		});
	});

	test("Chat and Responses use separate audio encoders and MIME gates", () => {
		const openAiForms = resolveModelRoute(model("openai-completions")).userMediaForms;
		expect(findSupportedMediaForm(openAiForms, "audio", "audio/x-wav")?.normalizedFormat).toBe("wav");
		expect(findSupportedMediaForm(openAiForms, "audio", "audio/mpeg")?.normalizedFormat).toBe("mp3");
		expect(findSupportedMediaForm(openAiForms, "audio", "audio/ogg")).toBeUndefined();
		const responses = resolveModelRoute(model("openai-responses"));
		expect(findSupportedMediaForm(responses.userMediaForms, "audio", "audio/ogg")?.wireShape).toBe("audio_url");
		expect(findSupportedMediaForm(responses.toolResultMediaForms, "audio", "audio/pcm")?.wireShape).toBe("audio_url");
		expect(findSupportedMediaForm(responses.userMediaForms, "audio", "audio/flac")).toBeUndefined();

		const googleForms = resolveModelRoute(model("google-generative-ai")).userMediaForms;
		expect(findSupportedMediaForm(googleForms, "audio", "audio/mpeg")?.wireShape).toBe("inlineData");
	});

	test("hoisted Responses audio respects the selected member and a narrower tool input", () => {
		const routed = model("openai-codex-responses", {
			vendorInputByWireModel: { silent: ["text"], audio: ["text", "audio"] },
		});
		expect(resolveModelRoute(routed, undefined, "silent").toolResultInput).toEqual(["text"]);
		routed.toolResultInput = ["text"];
		const route = resolveModelRoute(routed, undefined, "audio");
		expect(route.input).toEqual(["text", "audio"]);
		expect(route.toolResultInput).toEqual(["text"]);
	});

	test("a richer sibling can hoist clips while explicit tool restrictions still apply", () => {
		const routed = model("openai-completions", {
			input: ["text", "audio"],
			vendorInputByWireModel: { sibling: ["text", "audio", "video"] },
		});
		expect(resolveModelRoute(routed, undefined, "sibling").toolResultInput).toEqual(["text", "audio", "video"]);
		routed.toolResultInput = ["text"];
		expect(resolveModelRoute(routed, undefined, "sibling").toolResultInput).toEqual(["text"]);
	});

	test("configured input outranks per-wire evidence but not the transport", () => {
		const configured = model("openai-responses", {
			inputConfig: ["text", "video"],
			vendorInputByWireModel: { sibling: ["text", "audio"] },
		});
		expect(resolveModelRoute(configured, undefined, "sibling")).toMatchObject({
			vendorInput: ["text", "video"],
			input: ["text"],
			toolResultInput: ["text"],
		});
	});

	test("selected collapsed member evidence changes effective support without a family union", () => {
		const routed = model("openai-completions", {
			id: "family",
			requestModelId: "family-off",
			reasoning: true,
			vendorInput: ["text", "audio"],
			vendorInputByWireModel: {
				"family-off": ["text", "audio"],
				"family-high": ["text"],
			},
			thinking: {
				mode: "effort",
				efforts: [Effort.High],
				effortRouting: { [Effort.High]: "family-high" },
			},
		});
		expect(resolveModelRoute(routed).input).toContain("audio");
		expect(resolveModelRoute(routed, Effort.High).input).toEqual(["text"]);
	});
	test("an unannotated routed wire id falls back to the model's default vendor input", () => {
		// Bundled models predate per-wire vendor evidence (models.json was not
		// regenerated for audio/video), so a routed wire id absent from the
		// per-wire map must fall back to the model's default vendor input rather
		// than resolving to an empty capability set that silently drops media.
		const routed = model("openai-completions", {
			id: "family",
			requestModelId: "family-off",
			reasoning: true,
			vendorInput: ["text", "image", "audio"],
			vendorInputByWireModel: {
				"family-off": ["text"],
			},
			thinking: {
				mode: "effort",
				efforts: [Effort.High],
				effortRouting: { [Effort.High]: "family-high" },
			},
		});
		// `family-high` is the routed wire id but is absent from the per-wire map.
		const route = resolveModelRoute(routed, Effort.High);
		expect(route.wireModelId).toBe("family-high");
		expect(route.vendorInput).toEqual(["text", "image", "audio"]);
		// The default fallback preserves audio support an empty set would drop.
		expect(route.input).toContain("audio");
	});
});
