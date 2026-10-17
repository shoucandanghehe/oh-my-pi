import { afterEach, describe, expect, it, vi } from "bun:test";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory, InputEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { buildSkillPromptMessage } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { BlobPutOptions, BlobPutResult } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { sessionCommandQueue } from "@oh-my-pi/pi-coding-agent/session/session-command-queue";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInputContext, draftParts, type Gate, gate } from "./helpers/tcodingagen16";

const ENTER = "enter";
const FOLLOW_UP = "ctrl+enter";
const originalImage: ImageContent = { type: "image", mimeType: "image/png", data: "b3JpZ2luYWw=" };
const newerImage: ImageContent = { type: "image", mimeType: "image/jpeg", data: "bmV3ZXI=" };
const transformedImage: ImageContent = { type: "image", mimeType: "image/jpeg", data: "cmVwbGFjZW1lbnQ=" };
const ORIGINAL = { images: [originalImage], links: ["local://original.png"] };

/** An extension whose `input` hook holds at `g`, then returns `result`. */
const holdInput =
	(g: Gate, result?: object): ExtensionFactory =>
	pi =>
		pi.on("input", async () => {
			await g.hold();
			return result;
		});

async function createHarness(factory: ExtensionFactory) {
	const runtime = new ExtensionRuntime();
	const generatedMessages: Array<string | (TextContent | ImageContent)[]> = [];
	runtime.sendUserMessage = async (content?: string | (TextContent | ImageContent)[]) => {
		if (content !== undefined) generatedMessages.push(content);
	};
	const sessionManager = SessionManager.inMemory(process.cwd());
	const blobs = new Map<string, Buffer>();
	vi.spyOn(sessionManager, "putBlob").mockImplementation(
		async (data: Buffer, options?: BlobPutOptions): Promise<BlobPutResult> => {
			const hash = new Bun.CryptoHasher("sha256").update(data).digest("hex");
			const displayPath = `blob:${hash}.${options?.extension ?? "bin"}`;
			blobs.set(displayPath, data);
			return { hash, path: `blob:${hash}`, displayPath, ref: `blob:sha256:${hash}` };
		},
	);
	const extension = await loadExtensionFromFactory(
		factory,
		process.cwd(),
		new EventBus(),
		runtime,
		"native-input-test",
	);
	const runner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, {} as ModelRegistry);
	const prompt = vi.fn(async (_text: string, _options?: PromptOptions) => true);
	const t = createInputContext({
		ctx: { sessionManager, settings: Settings.isolated({}) },
		session: {
			extensionRunner: runner,
			isStreaming: true,
			prompt,
			buildUserSkillPrompt: buildSkillPromptMessage,
			promptCustomMessage: vi.fn(async (_message: unknown, _options?: unknown) => {}),
			popLastQueuedMessage: () => undefined,
		},
	});
	const { ctx, editor, session } = t;
	Object.assign(ctx, { clearEditor: () => editor.clearDraft() });
	const queue = sessionCommandQueue(ctx.session);
	Object.defineProperty(ctx, "yieldCompaction", {
		get: () => queue.request,
		set: (request: InteractiveModeContext["yieldCompaction"]) => {
			queue.request = request;
		},
	});
	Object.assign(ctx, {
		hasPendingSubmission: () => false,
		handleCompactCommand: vi.fn(async () => "ok" as const),
		runYieldCompaction: vi.fn(),
	});
	const helpers = new UiHelpers(ctx);
	ctx.flushCompactionQueue = options => helpers.flushCompactionQueue(options);
	ctx.isKnownSlashCommand = text => helpers.isKnownSlashCommand(text);
	ctx.queueCompactionMessage = (text, mode, images, options) =>
		helpers.queueCompactionMessage(text, mode, images, options);
	const controller = new InputController(ctx);
	ctx.handleQueueCommand = (...args) => controller.handleQueueCommand(...args);
	controller.setupKeyHandlers();
	controller.setupEditorSubmitHandler();
	const onSubmit = editor.onSubmit;
	let enterCompletion: Promise<void> | undefined;
	editor.onSubmit = (text, richText) => {
		enterCompletion = Promise.resolve(onSubmit?.(text, richText));
		return enterCompletion;
	};
	const followUp = vi.spyOn(controller, "handleFollowUp");
	const press = (key: string) => t.press(key, key === ENTER ? { raw: "\r" } : undefined);
	function pressSubmit(key: string): Promise<void> {
		enterCompletion = undefined;
		const followUpCount = followUp.mock.calls.length;
		press(key);
		if (key === ENTER && enterCompletion) return enterCompletion;
		if (key === FOLLOW_UP && followUp.mock.calls.length === followUpCount + 1) {
			return followUp.mock.results[followUpCount].value as Promise<void>;
		}
		throw new Error("The editor did not dispatch the submit key");
	}
	/** Replace the draft with `text` and one image. */
	function draftWithImage(text = "original [Image #1]", image = originalImage, link = "local://original.png") {
		editor.pendingImages.splice(0, editor.pendingImages.length, image);
		editor.pendingImageLinks.splice(0, editor.pendingImageLinks.length, link);
		editor.setRichText(draftParts(editor, text));
	}
	/** Submit with `key`, run `edit` once `g` holds, then release it. */
	async function submitDuring(key: string, g: Gate, edit: () => void) {
		const submitting = pressSubmit(key);
		await g.entered;
		edit();
		g.release();
		await submitting;
	}
	const draft = () => ({ images: editor.pendingImages, links: editor.pendingImageLinks });
	return {
		ctx,
		controller,
		editor,
		session,
		prompt,
		blobs,
		generatedMessages,
		press,
		pressSubmit,
		draftWithImage,
		submitDuring,
		draft,
	};
}

afterEach(() => vi.restoreAllMocks());

describe("interactive native input ingress", () => {
	it("prewarms the focused conversation but keeps approval-owned drafts on Main", async () => {
		const h = await createHarness(() => {});
		h.editor.setText("main draft");
		expect(h.session.prewarmModelConnection).toHaveBeenCalledTimes(1);
		h.session.prewarmModelConnection.mockClear();

		const focusedPrewarm = vi.fn();
		Object.defineProperties(h.ctx, {
			focusedAgentId: { value: "child" },
			viewSession: { value: { ...h.session, prewarmModelConnection: focusedPrewarm } },
		});
		h.editor.setText("child draft");
		expect(focusedPrewarm).toHaveBeenCalledTimes(1);
		expect(h.session.prewarmModelConnection).not.toHaveBeenCalled();

		h.ctx.approvalOwnsComposer = true;
		h.editor.setText("approval draft");
		expect(h.session.prewarmModelConnection).toHaveBeenCalledTimes(1);
		expect(focusedPrewarm).toHaveBeenCalledTimes(1);
	});

	it("Ctrl+Enter chains partial text/image transforms and restores materialized images after rejection", async () => {
		const seen: InputEvent[] = [];
		const h = await createHarness(pi => {
			pi.on("input", event => {
				seen.push(event);
				return { text: "changed [Image #1]" };
			});
			pi.on("input", event => {
				seen.push(event);
				return { images: [transformedImage] };
			});
			pi.on("input", event => {
				seen.push(event);
				return { text: `${event.text} final` };
			});
		});
		h.prompt.mockRejectedValueOnce(new Error("queue rejected"));
		h.draftWithImage();

		await h.pressSubmit(FOLLOW_UP);

		const event = (text: string, images: ImageContent[]): InputEvent => ({
			type: "input",
			source: "interactive",
			text,
			images,
		});
		expect(seen).toEqual([
			event('original <IMG id="1" path="local://original.png"/>', [originalImage]),
			event("changed [Image #1]", [originalImage]),
			event("changed [Image #1]", [transformedImage]),
		]);
		expect(h.prompt.mock.calls).toEqual([
			[
				"changed [Image #1] final",
				expect.objectContaining({ streamingBehavior: "followUp", images: [transformedImage] }),
			],
		]);
		expect(h.editor.pendingImages).toEqual([transformedImage]);
		const link = h.editor.pendingImageLinks[0]!;
		expect(link.endsWith(".jpg")).toBe(true);
		expect(h.blobs.get(link)?.toString()).toBe("replacement");
		expect(h.ctx.showError).toHaveBeenCalledWith("queue rejected");
	});

	it("Ctrl+Enter detaches its draft before hooks so repeat submission and later typing cannot reuse it", async () => {
		const g = gate();
		const seen: string[] = [];
		const h = await createHarness(pi =>
			pi.on("input", async event => {
				seen.push(event.text);
				await g.hold();
			}),
		);
		h.draftWithImage();
		let repeated: Promise<void> | undefined;
		await h.submitDuring(FOLLOW_UP, g, () => {
			repeated = h.pressSubmit(FOLLOW_UP);
			h.draftWithImage("new draft [Image #1]", transformedImage, "local://new.jpeg");
		});
		await repeated;
		expect(seen).toEqual(['original <IMG id="1" path="local://original.png"/>']);
		expect(h.editor.expandedText()).toBe('new draft <IMG id="1" path="local://new.jpeg"/>');
		expect(h.draft()).toEqual({ images: [transformedImage], links: ["local://new.jpeg"] });
	});

	it.each([{ handled: true }, { text: "", images: [] }])(
		"Ctrl+Enter preserves a newer draft when its delayed hook returns %p",
		async result => {
			const g = gate();
			const h = await createHarness(holdInput(g, result));
			h.draftWithImage();
			await h.submitDuring(FOLLOW_UP, g, () => h.editor.setText("keep this draft"));
			expect(h.editor.expandedText()).toBe("keep this draft");
			expect(h.editor.pendingImages).toEqual([]);
		},
	);

	it("Ctrl+Enter preserves newer typing while placing transformed input in the compaction queue", async () => {
		const g = gate();
		const h = await createHarness(holdInput(g, { text: "queued after compaction" }));
		h.session.isCompacting = true;
		h.editor.setText("original");
		await h.submitDuring(FOLLOW_UP, g, () => h.editor.setText("new draft"));
		expect(h.ctx.compactionQueuedMessages).toMatchObject([{ text: "queued after compaction", mode: "followUp" }]);
		expect(h.editor.expandedText()).toBe("new draft");
	});

	it.each([
		["", "steer"],
		["/queue ", "followUp"],
		["-> ", "followUp"],
		["=> ", "followUp"],
	] as const)(
		"Enter with prefix %p queues its image and link after a hook, then restores them on edit",
		async (prefix, mode) => {
			const g = gate();
			const h = await createHarness(holdInput(g));
			h.session.isCompacting = true;
			h.draftWithImage(`${prefix}inspect [Image #1]`);
			await h.submitDuring(ENTER, g, () => h.draftWithImage("newer [Image #1]", newerImage, "local://new.jpg"));

			expect(h.ctx.compactionQueuedMessages).toMatchObject([
				{
					richText: ["inspect ", { type: "image", n: 1, link: "local://original.png" }],
					mode,
					images: [originalImage],
				},
			]);
			expect(h.editor.expandedText()).toBe('newer <IMG id="1" path="local://new.jpg"/>');
			expect(h.editor.pendingImages).toEqual([newerImage]);
			expect(h.editor.pendingImageLinks).toEqual(["local://new.jpg"]);

			h.controller.handleDequeue();
			expect(h.ctx.compactionQueuedMessages).toEqual([]);
			expect(h.editor.expandedText()).toBe(
				'inspect <IMG id="2" path="local://original.png"/>\n\nnewer <IMG id="1" path="local://new.jpg"/>',
			);
			expect(h.draft()).toEqual({
				images: [newerImage, originalImage],
				links: ["local://new.jpg", "local://original.png"],
			});
		},
	);

	it.each([
		{ text: "/queue /compact", key: ENTER, hold: "none" },
		{ text: "-> /compact", key: ENTER, hold: "compacting" },
		{ text: "=> /compact", key: ENTER, hold: "barrier" },
		{ text: "/queue /compact", key: FOLLOW_UP, hold: "none" },
		{ text: "/queue /compact", key: FOLLOW_UP, hold: "compacting" },
		{ text: "/compact", key: FOLLOW_UP, hold: "barrier" },
	])("returns $text ($key) after a session switch ($hold)", async ({ text, key, hold }) => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await createHarness(pi => {
			pi.on("input", async () => {
				entered.resolve();
				await release.promise;
			});
		});
		h.draftWithImage(`${text} soft keep [Image #1]`);
		const submitting = h.pressSubmit(key);
		await entered.promise;
		await h.ctx.sessionManager.newSession();
		h.session.isCompacting = hold === "compacting";
		const queue = sessionCommandQueue(h.ctx.session);
		const request =
			hold === "barrier"
				? { sessionId: h.ctx.sessionManager.getSessionId(), leafId: null, text: "/compact newer request" }
				: undefined;
		queue.request = request;
		h.draftWithImage("newer [Image #1]", newerImage, "local://new.jpg");
		release.resolve();
		await submitting;

		expect(h.editor.expandedText()).toBe(
			'/compact soft keep <IMG id="2" path="local://original.png"/>\n\nnewer <IMG id="1" path="local://new.jpg"/>',
		);
		expect(h.editor.pendingImages).toEqual([newerImage, originalImage]);
		expect(h.editor.pendingImageLinks).toEqual(["local://new.jpg", "local://original.png"]);
		expect(h.ctx.showWarning).toHaveBeenCalledTimes(1);
		expect(queue.request).toBe(request);
		expect(h.ctx.compactionQueuedMessages).toEqual([]);
		expect(h.ctx.handleCompactCommand).not.toHaveBeenCalled();
		expect(h.session.followUp).not.toHaveBeenCalled();
		expect(h.prompt).not.toHaveBeenCalled();
	});

	it("holds a queued compact in the same session and leaves newer input untouched when it runs", async () => {
		const h = await createHarness(() => {});
		h.session.isCompacting = true;
		h.editor.setText("/queue /compact soft keep decisions");
		await h.pressSubmit(ENTER);
		expect(h.ctx.compactionQueuedMessages.map(item => item.text)).toEqual(["/compact soft keep decisions"]);
		expect(h.ctx.handleCompactCommand).not.toHaveBeenCalled();

		h.session.isCompacting = false;
		h.draftWithImage("newer [Image #1]", newerImage, "local://new.jpg");
		await h.ctx.flushCompactionQueue();
		expect(h.ctx.handleCompactCommand).toHaveBeenCalledWith("keep decisions", "soft");
		expect(h.editor.expandedText()).toBe('newer <IMG id="1" path="local://new.jpg"/>');
		expect(h.editor.pendingImageLinks).toEqual(["local://new.jpg"]);
	});

	it("a slow compact hook holds a later Enter queue submission behind the compaction", async () => {
		const g = gate();
		const h = await createHarness(pi =>
			pi.on("input", async event => {
				if (event.text.startsWith("/compact")) await g.hold();
			}),
		);
		h.editor.setText("/compact soft keep decisions");
		const compacting = h.pressSubmit(FOLLOW_UP);
		await g.entered;
		h.editor.setText("/queue inspect the result");
		const submitting = h.pressSubmit(ENTER);
		g.release();
		await Promise.all([compacting, submitting]);

		expect(h.ctx.yieldCompaction?.text).toBe("/compact soft keep decisions");
		expect(h.ctx.compactionQueuedMessages.map(message => message.text)).toEqual(["inspect the result"]);
		expect(h.session.followUp).not.toHaveBeenCalled();
	});

	it("Ctrl+Enter /queue queues the attachments of its detached draft", async () => {
		const h = await createHarness(() => {});
		h.draftWithImage("/queue inspect [Image #1]");
		await h.pressSubmit(FOLLOW_UP);
		expect(h.session.followUp.mock.calls).toEqual([
			[
				'inspect <IMG id="1" path="local://original.png"/>',
				[originalImage],
				{ richText: ["inspect ", { type: "image", n: 1, link: "local://original.png" }] },
			],
		]);
	});

	it("Ctrl+Enter /queue that rejects (held in the queue call or its input hook) restores it beside a newer draft", async () => {
		for (const holdIn of ["queue", "hook"]) {
			const g = gate();
			const h = await createHarness(holdIn === "hook" ? holdInput(g) : () => {});
			h.session.followUp.mockImplementationOnce(async () => {
				if (holdIn === "queue") await g.hold();
				throw new Error("queue rejected");
			});
			h.draftWithImage("/queue inspect [Image #1]");
			// Typed after the draft detached for dispatch.
			await h.submitDuring(FOLLOW_UP, g, () =>
				h.draftWithImage("newer [Image #1]", newerImage, "local://newer.jpg"),
			);

			expect(h.session.followUp.mock.calls).toEqual([
				[
					'inspect <IMG id="1" path="local://original.png"/>',
					[originalImage],
					{ richText: ["inspect ", { type: "image", n: 1, link: "local://original.png" }] },
				],
			]);
			expect(h.editor.expandedText()).toBe(
				'/queue inspect <IMG id="2" path="local://original.png"/>\n\nnewer <IMG id="1" path="local://newer.jpg"/>',
			);
			expect(h.draft()).toEqual({
				images: [newerImage, originalImage],
				links: ["local://newer.jpg", "local://original.png"],
			});
			expect(h.ctx.showError).toHaveBeenCalledWith("queue rejected");
		}
	});

	it("Ctrl+Enter /queue that rejects after queueing some messages restores the rest beside a newer draft", async () => {
		const g = gate();
		const h = await createHarness(() => {});
		h.session.followUp.mockImplementationOnce(async () => {});
		h.session.followUp.mockImplementationOnce(async () => {
			await g.hold();
			throw new Error("queue rejected");
		});
		h.draftWithImage("/queue 1. first [Image #1]\n2. second");
		await h.submitDuring(FOLLOW_UP, g, () => h.draftWithImage("newer [Image #1]", newerImage, "local://newer.jpg"));

		expect(h.session.followUp.mock.calls).toEqual([
			[
				'first <IMG id="1" path="local://original.png"/>',
				[originalImage],
				{ richText: ["first ", { type: "image", n: 1, link: "local://original.png" }] },
			],
			["second", undefined, { richText: ["second"] }],
		]);
		expect(h.editor.expandedText()).toBe('=> second\n\nnewer <IMG id="1" path="local://newer.jpg"/>');
		expect(h.editor.pendingImages).toEqual([newerImage]);
		expect(h.ctx.showError).toHaveBeenCalledWith("queue rejected");
	});

	it("Ctrl+Enter /queue keeps a newer draft typed while its input hook ran", async () => {
		const g = gate();
		const h = await createHarness(holdInput(g));
		h.editor.setText("/queue inspect the result");
		await h.submitDuring(FOLLOW_UP, g, () => h.draftWithImage("newer [Image #1]"));
		expect(h.session.followUp.mock.calls).toEqual([["inspect the result", undefined, { richText: undefined }]]);
		expect(h.editor.expandedText()).toBe('newer <IMG id="1" path="local://original.png"/>');
		expect(h.draft()).toEqual(ORIGINAL);
	});

	it("Enter keeps a newer draft identical to the submission when a delayed hook handles it", async () => {
		const g = gate();
		const h = await createHarness(holdInput(g, { handled: true }));
		h.editor.setText("same text");
		await h.submitDuring(ENTER, g, () => h.editor.setText("same text"));
		expect(h.editor.expandedText()).toBe("same text");
	});

	it("Ctrl+Enter restores a rejected submission alongside newer text and image attachments", async () => {
		const g = gate();
		const h = await createHarness(holdInput(g));
		h.prompt.mockRejectedValueOnce(new Error("queue rejected"));
		h.draftWithImage();
		await h.submitDuring(FOLLOW_UP, g, () =>
			h.draftWithImage("new draft [Image #1]", transformedImage, "local://new.jpeg"),
		);
		expect(h.editor.expandedText()).toContain('original <IMG id="2" path="local://original.png"/>');
		expect(h.editor.expandedText()).toContain('new draft <IMG id="1" path="local://new.jpeg"/>');
		expect(h.draft()).toEqual({
			images: [transformedImage, originalImage],
			links: ["local://new.jpeg", "local://original.png"],
		});
	});

	it("Ctrl+Enter skill dispatch preserves drafts typed during both interception and queue rejection", async () => {
		using temp = TempDir.createSync("@omp-native-input-skill-");
		const hook = gate();
		const dispatch = gate();
		const h = await createHarness(holdInput(hook));
		const filePath = temp.join("SKILL.md");
		await Bun.write(filePath, "---\nname: review\ndescription: Draft ownership probe\n---\nReview the request.\n");
		h.ctx.skillCommands.set("skill:review", {
			name: "review",
			description: "",
			filePath,
			baseDir: temp.path(),
			source: "test",
		});
		h.session.promptCustomMessage.mockImplementation(async () => {
			await dispatch.hold();
			throw new Error("skill queue rejected");
		});
		h.draftWithImage("/skill:review original [Image #1]");
		let duringDispatch = "";
		await h.submitDuring(FOLLOW_UP, hook, () => {
			h.draftWithImage("new draft [Image #1]", transformedImage, "local://new.jpeg");
			void dispatch.entered.then(() => {
				duringDispatch = h.editor.expandedText();
				h.editor.insertText(" still typing");
				dispatch.release();
			});
		});
		expect(duringDispatch).toBe('new draft <IMG id="1" path="local://new.jpeg"/>');
		expect(h.editor.expandedText()).toBe(
			'/skill:review original <IMG id="2" path="local://original.png"/>\n\nnew draft <IMG id="1" path="local://new.jpeg"/> still typing',
		);
		expect(h.draft()).toEqual({
			images: [transformedImage, originalImage],
			links: ["local://new.jpeg", "local://original.png"],
		});
	});

	it("Ctrl+Enter restores a rejected builtin /new alongside a newer draft", async () => {
		const g = gate();
		const h = await createHarness(pi => pi.on("input", () => ({ text: "/new", images: [transformedImage] })));
		h.ctx.clearTransientSessionUi = vi.fn();
		h.ctx.session.newSession = async () => {
			await g.hold();
			throw new Error("new session rejected");
		};
		const commands = new CommandController(h.ctx);
		h.ctx.handleNewCommand = () => commands.handleClearCommand();
		h.draftWithImage("/new original [Image #1]");
		await h.submitDuring(FOLLOW_UP, g, () => h.draftWithImage("newer [Image #1]"));

		expect(h.editor.expandedText()).toBe('/new\n\nnewer <IMG id="1" path="local://original.png"/>');
		expect(h.editor.pendingImages).toEqual([originalImage, transformedImage]);
		const link = h.editor.pendingImageLinks[1]!;
		expect(h.blobs.get(link)?.toString()).toBe("replacement");
		expect(h.editor.pendingImageLinks).toEqual(["local://original.png", link]);
		expect(h.ctx.showError).toHaveBeenCalledWith("new session rejected");
		expect(h.prompt).not.toHaveBeenCalled();
	});

	it("Ctrl+Enter restores an unsubmitted mode command beside a newer draft typed during its hook", async () => {
		const g = gate();
		const h = await createHarness(holdInput(g));
		// Goal mode is active, so /plan warns and declines without submitting.
		const handlePlanModeCommand = vi.fn(async (_prompt?: string, _input?: unknown) => false);
		h.ctx.handlePlanModeCommand = handlePlanModeCommand;
		h.draftWithImage("/plan fix [Image #1]");
		await h.submitDuring(FOLLOW_UP, g, () => h.draftWithImage("newer [Image #1]", newerImage, "local://newer.jpg"));

		expect(handlePlanModeCommand).toHaveBeenCalledWith('fix <IMG id="1" path="local://original.png"/>', {
			images: [originalImage],
			imageLinks: ["local://original.png"],
			richText: ["fix ", { type: "image", n: 1, link: "local://original.png" }],
		});
		expect(h.editor.expandedText()).toBe(
			'/plan fix <IMG id="2" path="local://original.png"/>\n\nnewer <IMG id="1" path="local://newer.jpg"/>',
		);
		expect(h.draft()).toEqual({
			images: [newerImage, originalImage],
			links: ["local://newer.jpg", "local://original.png"],
		});
		expect(h.prompt).not.toHaveBeenCalled();
	});

	it.each([
		["tan", "handleTanCommand"],
		["btw", "handleBtwCommand"],
	] as const)(
		"Enter /%s takes its images out of the composer, so the next draft cannot send them",
		async (command, handler) => {
			const g = gate();
			const h = await createHarness(() => {});
			const handle = vi.fn(async (_text: string, _images?: ImageContent[]) => {
				await g.hold();
				return true;
			});
			h.ctx[handler] = handle;
			h.draftWithImage(`/${command} fix this block [Image #1]`);
			// Pasted while the command dispatches: the composer holds only this image, so it is #1.
			await h.submitDuring(ENTER, g, () => {
				h.editor.pendingImages.push(newerImage);
				h.editor.pendingImageLinks.push("local://newer.jpg");
				h.editor.setRichText(draftParts(h.editor, "newer [Image #1]"));
			});

			expect(handle).toHaveBeenCalledWith('fix this block <IMG id="1" path="local://original.png"/>', [
				originalImage,
			]);
			expect(h.draft()).toEqual({ images: [newerImage], links: ["local://newer.jpg"] });
			await h.pressSubmit(ENTER);
			expect(h.prompt).toHaveBeenCalledWith('newer <IMG id="1" path="local://newer.jpg"/>', {
				streamingBehavior: "steer",
				images: [newerImage],
				richText: ["newer ", { type: "image", n: 1, link: "local://newer.jpg" }],
			});
		},
	);

	it.each([
		["tan", "handleTanCommand"],
		["btw", "handleBtwCommand"],
	] as const)(
		"Enter /%s that does not start gives its draft back, with or without an image",
		async (command, handler) => {
			const h = await createHarness(() => {});
			h.ctx[handler] = vi.fn(async () => false);
			h.draftWithImage(`/${command} fix this block [Image #1]`);
			await h.pressSubmit(ENTER);
			expect(h.editor.expandedText()).toBe(`/${command} fix this block <IMG id="1" path="local://original.png"/>`);
			expect(h.draft()).toEqual(ORIGINAL);

			h.editor.clearDraft();
			h.editor.setText(`/${command} just text`);
			await h.pressSubmit(ENTER);
			expect(h.editor.expandedText()).toBe(`/${command} just text`);
		},
	);

	it.each([
		["omfg", "handleOmfgCommand", undefined],
		["handoff", "handleCompactCommand", undefined],
		["cleanse", "handleCleanseCommand", undefined],
		["tan", "handleTanCommand", { collabGuest: {} }],
	] as const)(
		"Enter /%s with an image it cannot take keeps the draft and does not run",
		async (command, handler, ctx) => {
			const h = await createHarness(() => {});
			Object.assign(h.ctx, ctx);
			const run = vi.fn(async () => true);
			Object.assign(h.ctx, { [handler]: run });
			h.draftWithImage(`/${command} look at this [Image #1]`);

			await h.pressSubmit(ENTER);

			expect(run).not.toHaveBeenCalled();
			if (ctx) expect(h.ctx.showStatus).toHaveBeenCalledWith(`/${command} is host-only during a collab session`);
			else
				expect(h.ctx.showWarning).toHaveBeenCalledWith(`/${command} takes text only; remove the images to run it`);
			expect(h.editor.expandedText()).toBe(`/${command} look at this <IMG id="1" path="local://original.png"/>`);
			expect(h.draft()).toEqual(ORIGINAL);
		},
	);

	it("Enter /tan detaches its image before its input hook runs", async () => {
		const g = gate();
		const h = await createHarness(holdInput(g));
		h.ctx.handleTanCommand = vi.fn(async () => true);
		h.draftWithImage("/tan fix this block [Image #1]");
		// The old image is already detached, so the new image is #1.
		await h.submitDuring(ENTER, g, () => {
			h.editor.pendingImages.push(newerImage);
			h.editor.pendingImageLinks.push("local://newer.jpg");
			h.editor.setRichText(draftParts(h.editor, "newer [Image #1]"));
		});
		expect(h.editor.expandedText()).toBe('newer <IMG id="1" path="local://newer.jpg"/>');
		expect(h.editor.pendingImages).toEqual([newerImage]);
		await h.pressSubmit(ENTER);
		expect(h.prompt).toHaveBeenCalledWith('newer <IMG id="1" path="local://newer.jpg"/>', {
			streamingBehavior: "steer",
			images: [newerImage],
			richText: ["newer ", { type: "image", n: 1, link: "local://newer.jpg" }],
		});
	});

	it.each(["/clear", "/export"])(
		"Ctrl+Enter preserves newer drafts across delayed %s builtin dispatch",
		async command => {
			const hook = gate();
			const run = gate();
			const h = await createHarness(holdInput(hook));
			h.ctx.handleResetContextCommand = run.hold;
			h.ctx.handleExportCommand = run.hold;
			h.editor.setText(command);
			let duringCommand = "";
			await h.submitDuring(FOLLOW_UP, hook, () => {
				h.draftWithImage("newer [Image #1]");
				void run.entered.then(() => {
					duringCommand = h.editor.expandedText();
					h.editor.setText(`${duringCommand} still typing`);
					run.release();
				});
			});
			expect(duringCommand).toBe('newer <IMG id="1" path="local://original.png"/>');
			expect(h.editor.expandedText()).toBe('newer <IMG id="1" path="local://original.png"/> still typing');
			expect(h.draft()).toEqual(ORIGINAL);
			expect(h.prompt).not.toHaveBeenCalled();
		},
	);

	describe.each([
		["Enter", ENTER],
		["Ctrl+Enter", FOLLOW_UP],
	])("%s", (_label, key) => {
		it("stops handlers and built-in commands when native input is handled", async () => {
			const downstream = vi.fn();
			const h = await createHarness(pi => {
				pi.on("input", () => ({ handled: true }));
				pi.on("input", downstream);
			});
			h.editor.setText("/clear");
			await h.pressSubmit(key);
			expect(downstream).not.toHaveBeenCalled();
			expect(h.ctx.handleClearCommand).not.toHaveBeenCalled();
			expect(h.prompt).not.toHaveBeenCalled();
			expect(h.editor.expandedText()).toBe("");
		});

		it("consumes transformed-empty input before compaction queueing", async () => {
			const h = await createHarness(pi => pi.on("input", () => ({ text: "  ", images: [] })));
			h.session.isCompacting = true;
			h.draftWithImage();
			await h.pressSubmit(key);
			expect(h.ctx.compactionQueuedMessages).toEqual([]);
			expect(h.prompt).not.toHaveBeenCalled();
			expect(h.editor.expandedText()).toBe("");
			expect(h.draft()).toEqual({ images: [], links: [] });
		});

		it("excludes focused chat and its command restrictions from main-session hooks", async () => {
			const input = vi.fn(() => ({ handled: true }));
			const h = await createHarness(pi => pi.on("input", input));
			const focusedPrompt = vi.fn(async (_text: string, _options?: unknown) => true);
			Object.defineProperties(h.ctx, {
				focusedAgentId: { value: "focused-task" },
				viewSession: { value: { ...h.session, prompt: focusedPrompt } },
			});
			for (const text of ["focused chat", "/clear", "!echo blocked", "$ print('blocked')"]) {
				h.editor.setText(text);
				await h.pressSubmit(key);
			}
			expect(focusedPrompt.mock.calls).toEqual([
				[
					"focused chat",
					{
						streamingBehavior: key === ENTER ? "steer" : "followUp",
						images: undefined,
						richText: ["focused chat"],
					},
				],
			]);
			expect(input).not.toHaveBeenCalled();
			expect(h.prompt).not.toHaveBeenCalled();
			expect(h.ctx.handleClearCommand).not.toHaveBeenCalled();
		});
	});

	it("Ctrl+Enter keeps omitted attachments but explicit images:[] removes images and links", async () => {
		let clearImages = false;
		const h = await createHarness(pi =>
			pi.on("input", () => (clearImages ? { text: "text only", images: [] } : { text: "changed [Image #1]" })),
		);
		h.prompt.mockRejectedValue(new Error("rejected"));
		h.draftWithImage();
		await h.pressSubmit(FOLLOW_UP);
		expect(h.draft()).toEqual(ORIGINAL);
		expect(h.blobs.size).toBe(0);

		clearImages = true;
		await h.pressSubmit(FOLLOW_UP);
		expect(h.prompt.mock.calls[1]).toEqual([
			"text only",
			expect.objectContaining({ streamingBehavior: "followUp", images: [] }),
		]);
		expect(h.editor.expandedText()).toBe("text only");
		expect(h.draft()).toEqual({ images: [], links: [] });
	});

	it("Enter dispatches input once, while continue shortcuts bypass input handlers as resumes", async () => {
		const seen: InputEvent[] = [];
		const h = await createHarness(pi =>
			pi.on("input", event => {
				seen.push(event);
				return { text: "transformed" };
			}),
		);
		h.editor.setText("original");
		await h.pressSubmit(ENTER);
		expect(seen).toEqual([{ type: "input", source: "interactive", text: "original", images: undefined }]);
		expect(h.prompt.mock.calls).toEqual([
			["transformed", expect.objectContaining({ streamingBehavior: "steer", images: undefined })],
		]);

		const callback = vi.fn();
		h.ctx.onInputCallback = callback;
		for (const text of [".", "c"]) {
			h.editor.setText(text);
			await h.pressSubmit(ENTER);
		}
		expect(callback).toHaveBeenCalledTimes(2);
		expect(callback.mock.calls[0][0]).toMatchObject({ resume: true, started: true });
		expect(seen).toHaveLength(1);
		expect(h.prompt).toHaveBeenCalledTimes(1);
	});

	it("Ctrl+Enter transforms before compacting a skill-shaped input without expanding it", async () => {
		const seen: InputEvent[] = [];
		const h = await createHarness(pi =>
			pi.on("input", event => {
				seen.push(event);
				return { text: "/skill:review changed [Image #1]", images: [transformedImage] };
			}),
		);
		h.session.isCompacting = true;
		h.ctx.skillCommands.set("skill:review", {
			name: "review",
			description: "",
			filePath: "unread-skill-path",
			baseDir: process.cwd(),
			source: "test",
		});
		h.draftWithImage();
		await h.pressSubmit(FOLLOW_UP);

		expect(h.ctx.compactionQueuedMessages).toMatchObject([
			{
				richText: ["/skill:review changed ", { type: "image", n: 1, link: expect.stringMatching(/^blob:/) }],
				mode: "followUp",
				images: [transformedImage],
			},
		]);
		expect(seen).toHaveLength(1);
		expect(h.prompt).not.toHaveBeenCalled();
		expect(h.editor.pendingImages).toEqual([]);
	});

	it("a delayed Ctrl+Enter handler leaves display, abort and shutdown keys responsive and retains generated work", async () => {
		const g = gate();
		const downstream = vi.fn();
		const h = await createHarness(pi => {
			pi.on("input", async () => {
				await g.hold();
				pi.sendUserMessage("handler-generated work");
				return { handled: true };
			});
			pi.on("input", downstream);
		});
		h.editor.setText("local action");
		await h.submitDuring(FOLLOW_UP, g, () => {
			for (const key of ["alt+l", "escape", "ctrl+c", "ctrl+c"]) h.press(key);
			expect(h.ctx.resetDisplayAfterAppearanceRefresh).toHaveBeenCalled();
			expect(h.session.abort).toHaveBeenCalledTimes(1);
			expect(h.ctx.shutdown).toHaveBeenCalledTimes(1);
			expect(h.prompt).not.toHaveBeenCalled();
		});
		expect(h.generatedMessages).toEqual(["handler-generated work"]);
		expect(downstream).not.toHaveBeenCalled();
		expect(h.prompt).not.toHaveBeenCalled();
	});
});
