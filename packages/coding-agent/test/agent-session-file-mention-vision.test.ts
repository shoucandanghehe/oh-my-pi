import { afterEach, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { resolveModelRoute } from "@oh-my-pi/pi-catalog/media-capabilities";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { processFileArguments } from "@oh-my-pi/pi-coding-agent/cli/file-processor";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BeforeAgentStartEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { submitCliPrompt } from "@oh-my-pi/pi-coding-agent/modes/skill-command";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createTestImageDescriptions } from "./helpers/image-description";
import { captureFetchBodies, LeanSessionKit } from "./helpers/sdk-lean-session";
import { testModel } from "./helpers/t-model-3";

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

afterEach(() => vi.restoreAllMocks());

it("sends each native CLI file once on the selected Chat route", async () => {
	await using kit = new LeanSessionKit("pi-cli-media-", { keys: ["test"] });
	const bodies = captureFetchBodies();
	const model = testModel({ id: "media", input: ["text", "image", "audio", "video"] });
	const session = await kit.start({ model });
	const wav = kit.dir.join("sample.wav");
	const mp4 = kit.dir.join("clip.mp4");
	await Bun.write(wav, "RIFF");
	await Bun.write(mp4, "clip");
	const files = await processFileArguments([wav, mp4], { route: resolveModelRoute(model) });
	await submitCliPrompt({ skillCommands: new Map(), session }, `${files.text}compare files`, {
		images: files.images,
		audios: files.audios,
		commandStart: files.text.length,
	});
	const request = bodies.find(body => body.includes("compare files"));
	const messages: { role: string; content: string | { type: string }[] }[] = JSON.parse(request!).messages;
	const media = messages.flatMap(message =>
		message.role === "user" && Array.isArray(message.content)
			? message.content.filter(part => part.type !== "text")
			: [],
	);
	expect<unknown>(media).toEqual([
		{ type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
		{ type: "video_url", video_url: { url: "data:video/mp4;base64,Y2xpcA==" } },
	]);
});

it("shows direct and @-mentioned media to before_agent_start without sending a second copy", async () => {
	await using kit = new LeanSessionKit("pi-file-mention-media-", { keys: ["test"] });
	const bodies = captureFetchBodies();
	const events: BeforeAgentStartEvent[] = [];
	const session = await kit.start({
		model: testModel({
			id: "media",
			input: ["text", "image", "audio", "video"],
			compat: { supportsDeveloperRole: true },
		}),
		extensions: [pi => void pi.on("before_agent_start", event => void events.push(event))],
	});
	await Bun.write(kit.dir.join("sample.wav"), "RIFF");
	await Bun.write(kit.dir.join("clip.mp4"), "clip");
	await Bun.write(kit.dir.join("note.txt"), "context from notes");
	const direct = { type: "audio", data: "SUQz", mimeType: "audio/mpeg" } as const;
	await session.sendUserMessage([
		{ type: "text", text: "compare @sample.wav @clip.mp4 @note.txt" },
		{ type: "image", data: PNG_BASE64, mimeType: "image/png" },
		direct,
	]);

	const event = events.find(event => event.prompt.includes("@sample.wav"));
	expect(event?.images).toMatchObject([{ type: "image" }]);
	expect(event?.attachments).toEqual([
		direct,
		{ type: "audio", data: "UklGRg==", mimeType: "audio/wav" },
		{ type: "video", data: "Y2xpcA==", mimeType: "video/mp4" },
	]);
	const request = bodies.find(body => body.includes("@sample.wav"));
	const messages: { role: string; content: string | { type: string }[] }[] = JSON.parse(request!).messages;
	expect(messages.find(message => JSON.stringify(message.content).includes("context from notes"))?.role).toBe(
		"developer",
	);
	const media = messages.flatMap(message =>
		Array.isArray(message.content)
			? message.content
					.filter(part => part.type === "input_audio" || part.type === "video_url")
					.map(part => [message.role, part])
			: [],
	);
	expect<unknown>(media).toEqual([
		["user", { type: "input_audio", input_audio: { data: "SUQz", format: "mp3" } }],
		["user", { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } }],
		["user", { type: "video_url", video_url: { url: "data:video/mp4;base64,Y2xpcA==" } }],
	]);
});

it.each(["prompt", "wake"] as const)("includes relayed user media in the %s startup hook", async delivery => {
	await using kit = new LeanSessionKit("pi-custom-media-", { keys: ["test"] });
	const bodies = captureFetchBodies();
	const events: BeforeAgentStartEvent[] = [];
	const session = await kit.start({
		model: testModel({ id: "media", input: ["text", "audio"] }),
		extensions: [pi => void pi.on("before_agent_start", event => void events.push(event))],
	});
	const clip = { type: "audio", data: "SUQz", mimeType: "audio/mpeg" } as const;
	const message = {
		customType: "relayed-user",
		display: true,
		attribution: "user" as const,
		content: [{ type: "text" as const, text: "transcribe the clip" }, clip],
	};
	if (delivery === "wake") await session.sendCustomMessage(message, { triggerTurn: true });
	else await session.promptCustomMessage(message);
	expect(bodies.find(body => body.includes("transcribe the clip"))).toContain("SUQz");
	expect(events.find(event => event.prompt === "transcribe the clip")?.attachments).toEqual([clip]);
});

it("describes an @-mentioned image for a text-only model (#16853)", async () => {
	using dir = TempDir.createSync("omp-file-mention-vision-");
	const imagePath = dir.join("shot.png");
	await Bun.write(imagePath, Buffer.from(PNG_BASE64, "base64"));

	const authStorage = await AuthStorage.create(":memory:");
	using _authCleanup = { [Symbol.dispose]: () => authStorage.close() };
	authStorage.keys.setRuntime("anthropic", "test-key");
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const textOnly: Model = { ...bundled, input: ["text"], vendorInput: ["text"] };
	const mock = createMockModel({ responses: [{ content: ["ok"] }] });
	const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
	const modelRegistry = new ModelRegistry(authStorage);
	const descriptions = createTestImageDescriptions({
		modelRegistry,
		settings,
		artifactsDir: dir.path(),
		description: "a single grey pixel",
	});
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: textOnly, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
			convertToLlm,
			transformProviderContext: descriptions.transform,
		}),
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry,
	});
	await using _sessionCleanup = { [Symbol.asyncDispose]: () => session.dispose() };

	await session.prompt(`@${imagePath} what does this say?`);

	expect(descriptions.calls).toHaveLength(1);
	const request = JSON.stringify(mock.calls[0]?.context.messages);
	expect(request).toContain("a single grey pixel");
	expect(request).not.toContain('"type":"image"');
});
