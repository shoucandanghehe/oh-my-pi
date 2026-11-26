import { afterEach, describe, expect, it, vi } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { captureFetchBodies, LeanSessionKit } from "./helpers/sdk-lean-session";
import { testModel } from "./helpers/t-model-3";
import { assistantMsg } from "./utilities";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const OMITTED = "[image omitted: the active model does not support image input]";
const QUESTION = "What word is written in the attached image? Reply with the word only, or say NO IMAGE.";
const DESCRIPTION = "SECRET WORD: PINEAPPLE 42";

function sseContent(text: string): Response {
	const chunk = {
		choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

describe("session image replacement on a wire that strips images", () => {
	afterEach(() => vi.restoreAllMocks());

	it("keeps images for a vision effort even when the family defaults to text only", async () => {
		await using kit = new LeanSessionKit("pi-wire-routed-images-", { keys: ["test"] });
		const bodies = captureFetchBodies();
		const session = await kit.start({
			settings: Settings.isolated({ "compaction.enabled": false, "images.describeForTextModels": false }),
			model: testModel({
				id: "family",
				reasoning: true,
				compat: { thinkingFormat: "openai" },
				thinking: {
					mode: "effort",
					efforts: [Effort.Low, Effort.High],
					effortRouting: { low: "family-low", high: "family-high" },
				},
				vendorInputByWireModel: { "family-low": ["text"], "family-high": ["text", "image"] },
			}),
			thinkingLevel: Effort.High,
		});

		await session.sendUserMessage([
			{ type: "text", text: QUESTION },
			{ type: "image", data: PNG_1X1, mimeType: "image/png" },
		]);
		const request = bodies.find(body => body.includes(QUESTION));
		expect(request).toContain('"model":"family-high"');
		expect(request).toContain('"type":"image_url"');

		session.setThinkingLevel(Effort.Low);
		await session.sendUserMessage("Revisit the previous screenshot");
		const replay = bodies.find(body => body.includes("Revisit the previous screenshot"));
		expect(replay).toContain('"model":"family-low"');
		expect(replay).toContain(OMITTED);
		expect(replay).not.toContain('"type":"image_url"');
	});

	it("keeps tool-only vision within the image budget while omitting user images", async () => {
		await using kit = new LeanSessionKit("pi-wire-tool-images-", { keys: ["test"] });
		const bodies = captureFetchBodies();
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		const image = { type: "image", data: PNG_1X1, mimeType: "image/png" } as const;
		sessionManager.appendMessage({ role: "user", content: [image], timestamp: 1 });
		sessionManager.appendMessage({
			...assistantMsg(""),
			content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
			stopReason: "toolUse",
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [image, image],
			isError: false,
			timestamp: 3,
		});
		const session = await kit.start({
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "images.describeForTextModels": false }),
			model: { ...testModel({ id: "tool-vision", imageCountBudget: 1 }), toolResultInput: ["text", "image"] },
		});

		await session.sendUserMessage("Compare the tool screenshots");
		const request = bodies.find(body => body.includes("Compare the tool screenshots"));
		expect(request).toContain(OMITTED);
		expect(request?.match(/"type":"image_url"/g) ?? []).toHaveLength(1);
	});

	it("replaces history images with text before the provider transforms run", async () => {
		await using kit = new LeanSessionKit("pi-wire-stripped-images-", { keys: ["fireworks"] });
		const bodies = captureFetchBodies();
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		sessionManager.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "earlier screenshot" },
				{ type: "image", data: PNG_1X1, mimeType: "image/png" },
			],
			timestamp: Date.now(),
		});
		const session = await kit.start({
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "images.describeForTextModels": false }),
			// Declares image input; `compat.stripImageInput` drops images on the wire.
			model: getBundledModel("fireworks", "deepseek-v4-flash"),
			taskDepth: 1,
			agentId: "SubAgent",
		});

		await session.sendUserMessage("next");

		const request = bodies.find(body => body.includes("earlier screenshot"));
		// The session's own text-only replacement ran, not the wire's last-resort strip.
		expect(request).toContain(OMITTED);
		expect(request).not.toContain("model does not support vision");
		expect(request).not.toContain(PNG_1X1);
	});

	it("describes current-turn and history prompt images for a text-only model", async () => {
		const textOnly = testModel({ id: "coding-max" });
		const vision = testModel({ id: "vision", input: ["text", "image"] });
		await using kit = new LeanSessionKit("pi-wire-described-images-", { keys: ["test"] });
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([textOnly, vision]);
		const bodies: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch((_input, init) => {
				const body = String(init?.body ?? "");
				bodies.push(body);
				// Admission may transcode the PNG before the vision request, so match on the vision model.
				return sseContent(body.includes('"model":"vision"') ? DESCRIPTION : "ok");
			}),
		);

		const session = await kit.start({
			settings: Settings.isolated({
				"compaction.enabled": false,
				"images.describeForTextModels": true,
				modelRoles: { vision: "test/vision" },
			}),
			model: textOnly,
		});

		await session.sendUserMessage([
			{ type: "text", text: QUESTION },
			{ type: "image", data: PNG_1X1, mimeType: "image/png" },
		]);

		const request = bodies.find(body => body.includes(QUESTION));
		expect(request).toBeDefined();
		expect(request).toContain(DESCRIPTION);
		expect(request).not.toContain(OMITTED);
		expect(request).not.toContain(PNG_1X1);

		await session.sendUserMessage("What number was written next to the word?");
		const followUp = bodies.find(body => body.includes("What number was written next to the word?"));
		expect(followUp).toBeDefined();
		expect(followUp).toContain(DESCRIPTION);
		expect(followUp).not.toContain(OMITTED);
		expect(followUp).not.toContain(PNG_1X1);
	});
});
