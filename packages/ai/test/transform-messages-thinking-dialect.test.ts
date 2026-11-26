import { describe, expect, it } from "bun:test";
import { getDialectDefinition, renderDemotedThinking } from "@oh-my-pi/pi-ai/dialect";
import { convertCodexResponsesMessages } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { Api, AssistantMessage, Model, UserMessage } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel } from "./helpers/uai2";

/**
 * Cross-provider switches cannot replay a prior turn's `thinking` natively, so
 * `transformMessages` demotes it to `text`, usually in the TARGET model's
 * canonical thinking dialect. Claude targets get bare prose instead: Anthropic's
 * `reasoning_extraction` classifier flags thinking tags in prior history.
 * Same-model continuations keep the native block.
 */
const REASONING = "The user wants the Paris weather; I will call get_weather with city=Paris.";
const REPLY = { type: "text", text: "Checking the forecast." } as const;

const anthropicTurn = assistantMessage(
	[{ type: "thinking", thinking: REASONING, thinkingSignature: "anthropic-sig" }, REPLY],
	{ model: "claude-opus-4-8", stopReason: "stop" },
);
const geminiTurn = (content: AssistantMessage["content"]) =>
	assistantMessage(content, {
		api: "google-generative-ai",
		provider: "google",
		model: "gemini-3-pro-preview",
		stopReason: "stop",
	});
const gemini = testModel("google-generative-ai", "google", "gemini-3-pro-preview");
const claude = (id = "claude-sonnet-4-6") => testModel("anthropic-messages", "anthropic", id);

function transformedContent(turn: AssistantMessage, target: Model<Api>): AssistantMessage["content"] {
	const out = transformMessages([{ role: "user", content: "weather in Paris?", timestamp: 0 }, turn], target);
	const assistant = out.find((m): m is AssistantMessage => m.role === "assistant");
	if (!assistant) throw new Error("expected an assistant message in the transformed output");
	return assistant.content;
}

describe("transformMessages cross-provider thinking demotion → canonical dialect", () => {
	it("renders Anthropic reasoning as a Gemini ```thinking fence when switching to a Gemini target", () => {
		const fence = getDialectDefinition("gemini").renderThinking(REASONING);
		expect(fence).toContain("```thinking");
		expect(transformedContent(anthropicTurn, gemini)).toMatchObject([{ type: "text", text: fence }, REPLY]);
	});

	it("falls back to a neutral <think> block for control-token dialects", () => {
		// GPT resolves to harmony, whose renderThinking emits `<|channel|>` tokens that
		// must not leak into structured history.
		const [first] = transformedContent(anthropicTurn, testModel("openai-responses", "openai", "gpt-5"));
		const text = first?.type === "text" ? first.text : "";
		expect(text).toBe(renderDemotedThinking("gpt-5", REASONING));
		expect(text).not.toContain("<|");
		expect(text).toContain("<think>");
		expect(text).toContain(REASONING);
	});

	const user = (content: string): UserMessage => ({ role: "user", content, timestamp: 1 });

	it("leaves GPT's native reasoning to Responses and keeps foreign plaintext after a prefix edit", () => {
		const before = { type: "reasoning" as const, id: "rs_before", encrypted_content: "before", summary: [] };
		const after = { ...before, id: "rs_after", encrypted_content: "after" };
		for (const target of [
			testModel("openai-responses", "openai", "gpt-6.2-sol"),
			testModel("openai-codex-responses", "openai-codex", "gpt-6.2-sol"),
		]) {
			const gptTurn = (item: typeof before): AssistantMessage =>
				assistantMessage(
					[
						{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(item) },
						{ type: "text", text: "GPT answer." },
					],
					{ api: target.api, provider: target.provider, model: target.id, stopReason: "stop" },
				);
			const context = {
				messages: [
					gptTurn(before),
					{ ...user("Rewritten earlier input"), historyRewriteAt: 100 },
					gptTurn(after),
					user("What did Claude say?"),
					anthropicTurn,
					user("Continue"),
				],
			};
			const input =
				target.api === "openai-codex-responses"
					? convertCodexResponsesMessages(target, context)
					: buildResponsesInput({
							model: target,
							context,
							strictResponsesPairing: true,
							supportsImageDetailOriginal: false,
						});
			expect(input.filter(item => item.type === "reasoning")).toEqual([before, after]);
			expect(input).toContainEqual(
				expect.objectContaining({
					role: "assistant",
					content: [{ type: "output_text", text: renderDemotedThinking(target.id, REASONING), annotations: [] }],
				}),
			);
		}
	});

	it("still drops invalidated Claude thinking when a gateway serves Claude over Responses", () => {
		const target = testModel("openai-responses", "gateway", "claude-fable-5-1");
		const input = buildResponsesInput({
			model: target,
			context: {
				messages: [{ ...user("Edited"), historyRewriteAt: 100 }, anthropicTurn, user("Continue")],
			},
			strictResponsesPairing: true,
			supportsImageDetailOriginal: false,
		});
		expect(input.filter(item => "role" in item && item.role === "assistant")).toEqual([
			expect.objectContaining({
				content: [{ type: "output_text", text: REPLY.text, annotations: [] }],
			}),
		]);
	});

	it.each([
		"claude-opus-4-8",
		"claude-haiku-4-5",
		"claude-fable-5",
		"claude-mythos-5",
		// Bedrock cross-region inference profiles exercise dotted-prefix identity classification.
		"us.anthropic.claude-haiku-4-5-20251001-v1:0",
		"global.anthropic.claude-opus-4-8",
	])("renders demoted foreign reasoning as bare prose for Claude target %s", id => {
		const turn = geminiTurn([{ type: "thinking", thinking: REASONING, thinkingSignature: "google-sig" }, REPLY]);
		expect(renderDemotedThinking(id, REASONING)).toBe(REASONING);
		expect(transformedContent(turn, claude(id))).toMatchObject([{ type: "text", text: REASONING }, REPLY]);
	});

	it.each([
		["a demoted block that becomes final after empty thinking blocks drop", [`${REASONING}\n`, " \n\t"], REASONING],
		["whitespace already trailing bare demoted thinking", ["The plan is complete.\n \t"], "The plan is complete."],
	])("trims %s", (_, thoughts, expected) => {
		const turn = geminiTurn(
			thoughts.map((thinking, i) => ({
				type: "thinking",
				thinking,
				thinkingSignature: i === 0 ? "google-sig" : "",
			})),
		);
		expect(transformedContent(turn, claude())).toMatchObject([{ type: "text", text: expected }]);
	});

	it("keeps the native thinking block for a same-provider/same-model continuation", () => {
		const turn = geminiTurn([{ type: "thinking", thinking: REASONING, thinkingSignature: "g-sig" }]);
		expect(transformedContent(turn, gemini)[0]).toMatchObject({ type: "thinking", thinking: REASONING });
	});
});
