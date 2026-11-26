import { describe, expect, test } from "bun:test";
import { zenmuxModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { applyGlobalModelsDevFallback, buildGeneratedModel } from "../scripts/generate-models";
import { toModelSpec } from "../src/provider-models/bundled-references";
import { discoverById, listFetch, restoreEnvAfterEach } from "./helpers/ucatalog2";

restoreEnvAfterEach("ZENMUX_API_KEY");

const price = (value: number) => [{ value, unit: "perMTokens", currency: "USD" }];

describe("zenmux provider support", () => {
	test("routes Anthropic-owned models to anthropic-messages and the rest to openai-completions", async () => {
		const { fetch, calls } = listFetch([
			{
				id: "anthropic/claude-opus-4.6",
				owned_by: "anthropic",
				input_modalities: ["text", "image"],
				capabilities: { reasoning: true },
				pricings: {
					prompt: price(15),
					completion: price(75),
					input_cache_read: price(1.5),
					input_cache_write_1_h: price(18.75),
				},
			},
			{ id: "openai/gpt-5.2", owned_by: "openai", pricings: { prompt: price(1.25), completion: price(10) } },
		]);
		const options = zenmuxModelManagerOptions({ apiKey: "zenmux-test-key", fetch });
		expect(options.providerId).toBe("zenmux");
		const models = await discoverById(options);

		expect(calls[0]?.url).toBe("https://zenmux.ai/api/v1/models");
		expect(models.get("anthropic/claude-opus-4.6")).toMatchObject({
			api: "anthropic-messages",
			baseUrl: "https://zenmux.ai/api/anthropic",
			input: ["text", "image"],
			cost: { input: 15, cacheWrite: 18.75 },
		});
		expect(models.get("openai/gpt-5.2")).toMatchObject({
			api: "openai-completions",
			baseUrl: "https://zenmux.ai/api/v1",
			cost: { output: 10 },
		});
	});

	test("discovers models without an API key and sends no Authorization header", async () => {
		delete Bun.env.ZENMUX_API_KEY;
		const { fetch, calls } = listFetch([
			{
				id: "anthropic/claude-fable-5-free",
				owned_by: "anthropic",
				pricings: { prompt: price(0), completion: price(0) },
			},
		]);
		const models = await discoverById(zenmuxModelManagerOptions({ fetch }));
		expect(calls).toMatchObject([{ url: "https://zenmux.ai/api/v1/models", authorization: null }]);
		expect(models.get("anthropic/claude-fable-5-free")).toMatchObject({
			api: "anthropic-messages",
			baseUrl: "https://zenmux.ai/api/anthropic",
			cost: { input: 0 },
		});
	});

	test("cross-provider catalog references cannot add or remove media from a ZenMux route", async () => {
		const { fetchDynamicModels } = zenmuxModelManagerOptions({
			fetch: async () =>
				Response.json({
					data: [
						{ id: "meta/muse-spark-1.2", owned_by: "meta", input_modalities: ["text"] },
						{
							id: "meta/muse-spark-1.3",
							owned_by: "meta",
							input_modalities: ["text", "image", "file", "audio", "video"],
						},
					],
				}),
		});
		const [textRoute, audioRoute] = ((await fetchDynamicModels?.()) ?? []).map(model =>
			toModelSpec(buildGeneratedModel(model)),
		);
		const enriched = applyGlobalModelsDevFallback(
			[textRoute, audioRoute],
			[
				{ ...textRoute, provider: "kilo", input: ["text", "image", "audio", "video"], maxTokens: 943_718 },
				{ ...audioRoute, provider: "kilo", input: ["text", "image", "video"], maxTokens: 943_718 },
			],
		);

		const capabilities = enriched.map(spec => {
			const { input, vendorInput, toolResultInput, maxTokens } = buildGeneratedModel(spec);
			return { input, vendorInput, toolResultInput, maxTokens };
		});
		expect(capabilities).toEqual([
			{
				input: ["text", "image"],
				vendorInput: ["text", "image"],
				toolResultInput: ["text", "image"],
				maxTokens: 943_718,
			},
			{
				input: ["text", "image", "audio"],
				vendorInput: ["text", "image", "audio"],
				toolResultInput: ["text", "image", "audio"],
				maxTokens: 943_718,
			},
		]);
	});
});
