import { afterEach, beforeAll, describe, expect, it, type Mock, vi } from "bun:test";
import { Agent, agentPauseGate, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, Effort, type ImageContent, type Message } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { type } from "@oh-my-pi/omptype";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate as yieldToIo } from "node:timers/promises";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BTW_INJECT_MESSAGE_TYPE, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	ASIDE_STALE_MS,
	ASIDE_STALE_TURNS,
	BtwController,
	type BtwSpanMessage,
	type BtwWorkspaceAdapter,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { flattenRichText, type RichText } from "@oh-my-pi/pi-wire";
import { cfgBtwInject, cfgSteeringTarget } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { Composer } from "../../../src/ui/composer/composer";
import { actionKey } from "../../../src/ui/keys/hints";
import type { NativeWorkspaceSurface } from "@oh-my-pi/pi-coding-agent/modes/native-workspace/workspace";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { BTW_INJECT_LABEL, BTW_INJECTED_LABEL } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/btw-inject";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { BtwHistoryStore } from "@oh-my-pi/pi-coding-agent/session/btw-history";
import { BtwManager } from "@oh-my-pi/pi-coding-agent/session/btw-manager";
import type { BtwPromotionRequest } from "@oh-my-pi/pi-coding-agent/session/btw-thread";
import { BtwSessionStore } from "@oh-my-pi/pi-coding-agent/session/btw-session-store";
import type { BtwTurnOptions } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { recordAgentsContinued } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { findNode } from "@oh-my-pi/pi-coding-agent/ui/node-tree";
import { Shell, type TranscriptBlock } from "@oh-my-pi/pi-coding-agent/ui/shell/index";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { replaceTabs } from "@oh-my-pi/pi-coding-agent/utils/text-width";
import { isSettled, isUiNode, jsx, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { KITTY_PLACEHOLDER } from "@oh-my-pi/pi-tui/driver/images/kitty";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "@oh-my-pi/pi-coding-agent/ui/styles/messages/index";
import { DEFAULT_FIGURE_CELL, figureWorkSettled } from "../../../src/ui/transcript/figures";
import { KITTY } from "../../ui/transcript/messages/harness";
import { bubbleEvent, keypathOf, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { TspMenuProps, TspSegProps } from "@oh-my-pi/pi-wire";
import { TempDir } from "@oh-my-pi/pi-utils";
import { messageTexts, useSessionHarness } from "../../helpers/agent-session-8";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import {
	btwShellMembers,
	historySheet,
	inlineText,
	isNoteBlock,
	nodeText,
	noteIn,
	notesIn,
	setNative,
} from "../../helpers/btw-ui";
import { tuiSlash } from "../../helpers/codingagen-29";
import { keyEvent } from "../../helpers/input-harness";
import { attachTerminal, createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { createModeTerminal } from "../../helpers/mode-terminal";
import { nativeShell } from "../../helpers/native-shell";
import { waitFor } from "../../helpers/t-coding-agen-34";
import { assistantMessage } from "../../helpers/tcodingagen17";

interface TurnResult {
	replyText: string;
	assistantMessage: AssistantMessage;
	messages: Message[];
}
type Turn = Mock<(args: BtwTurnOptions) => Promise<TurnResult>>;
type Session = InteractiveModeContext["session"];
type Ctx = InteractiveModeContext & {
	setTestLeafId(nextLeafId: string | null): void;
	setTestSessionId(nextSessionId: string): void;
	setShowImages(visible: boolean): void;
};

const reply = (text: string): TurnResult => {
	const message = assistantMessage(text);
	return { replyText: text, assistantMessage: message, messages: [message] };
};
const answering = (text = "Answer"): Turn => vi.fn(async () => reply(text));
const hanging = (): Turn => vi.fn(() => Promise.withResolvers<TurnResult>().promise);
const failing = (): Turn =>
	vi.fn(async () => {
		throw new Error("boom");
	});
/** A turn held open until the test resolves `pending`. */
function held() {
	const pending = Promise.withResolvers<TurnResult>();
	return { pending, turn: vi.fn((_args: BtwTurnOptions) => pending.promise) as Turn };
}

type FakeSession = Session & {
	queuedMessages: unknown[];
	emit(event: { type: string; message?: unknown }): void;
};

function fakeSession(runEphemeralTurn: Turn, extra: object = {}): FakeSession {
	const listeners = new Set<(event: { type: string; message?: unknown }) => void>();
	const queuedMessages: unknown[] = [];
	const session = Object.assign(
		{
			model: { provider: "anthropic", id: "claude-sonnet-4-5" },
			isStreaming: false,
			messages: [] as Message[],
			runEphemeralTurn,
			runBtwTurn: runEphemeralTurn,
			subscribe(listener: (event: { type: string; message?: unknown }) => void) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			emit(event: { type: string; message?: unknown }) {
				for (const listener of Array.from(listeners)) listener(event);
			},
			queuedMessages,
			isQueuedMessage: (message: unknown) => queuedMessages.includes(message),
			/** A `btw → main` message reaches the same `prompt` mock, its type in the options. */
			promptCustomMessage(
				this: { prompt?: (text: unknown, options?: object) => Promise<boolean>; isStreaming?: boolean },
				message: { customType: string; content: unknown; display: boolean },
				options?: { onPromptQueued?: (queued: readonly object[]) => void; onPromptAdmitted?: () => void },
			) {
				// As the session does: while main runs, the message object lands on its queue right before admission.
				const streaming = this.isStreaming === true;
				const onPromptAdmitted = () => {
					if (streaming) {
						queuedMessages.push(message);
						options?.onPromptQueued?.([message]);
					}
					options?.onPromptAdmitted?.();
				};
				return (
					this.prompt?.(message.content, {
						...options,
						onPromptAdmitted,
						customType: message.customType,
						display: message.display,
					}) ?? Promise.resolve(true)
				);
			},
		},
		extra,
	);
	return session as unknown as FakeSession;
}

/** Main takes its next queued message into its transcript. */
function consumeQueued(session: FakeSession): void {
	const message = session.queuedMessages.shift();
	if (message === undefined) throw new Error("No queued message to consume");
	session.messages.push(message as Message);
	session.emit({ type: "message_end", message });
}

/** The user takes the queue back (Esc, Alt+Up): what it held never reaches main's transcript. */
async function takeQueueBack(session: FakeSession): Promise<void> {
	session.queuedMessages.length = 0;
	session.emit({ type: "queue_update" });
	await drain();
}

/** A focused subagent's session; subagents adopt the parent's artifacts directory. */
function focusedSession(turn: Turn, artifacts?: string): Session {
	return fakeSession(turn, {
		sessionManager: {
			getLeafId: () => "worker-leaf",
			getSessionId: () => "worker-session",
			getArtifactsDir: () => artifacts,
			ensureOnDisk: async () => {},
		},
	});
}

const focus = (ctx: InteractiveModeContext, session: Session) =>
	Object.assign(ctx, { focusedAgentId: "Worker" as string | undefined, viewSession: session });

function makeCtx(session: Session, settings: Readonly<Record<string, unknown>> = {}): Ctx {
	let leafId: string | null = "leaf-1";
	let sessionId = "session-1";
	const showImages = signal(settings["terminal.showImages"] !== false);
	return {
		...btwShellMembers(new Shell()),
		keybindings: KeybindingsManager.inMemory(),
		terminalActivity: { set: vi.fn(), release: vi.fn() },
		session,
		settings: Settings.isolated(settings),
		figureDisplay: {
			showImages,
			renderSvg: () => true,
			renderEmbeds: () => true,
			figureCell: () => DEFAULT_FIGURE_CELL,
			figureRows: () => undefined,
		},
		setShowImages: showImages.set,
		sessionManager: {
			getLeafId: () => leafId,
			getBranch: () => [],
			getSessionId: () => sessionId,
			getArtifactsDir: () => undefined,
			getCwd: () => os.tmpdir(),
			ensureOnDisk: async () => {},
		},
		showStatus: vi.fn(),
		showError: vi.fn(),
		composer: { tabIdle: () => false },
		handleBtwBranch: vi.fn(async () => {}),
		handleImagePaste: vi.fn(async () => false),
		handleImagePathPaste: vi.fn(async () => {}),
		// Speech-to-text off: the space bar types.
		dictationSpaceHold: () => ({ enabled: () => false, onStart: () => {}, onEnd: () => {} }),
		setTestLeafId(next: string | null) {
			leafId = next;
		},
		setTestSessionId(next: string) {
			sessionId = next;
		},
	} as unknown as Ctx;
}

async function drain(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

interface AskOptions {
	turn?: Turn;
	session?: Session;
	settings?: Record<string, unknown>;
	native?: boolean;
	question?: string;
	images?: ImageContent[];
}

/** Asks one side question on a fresh controller and lets its answer settle. */
async function ask(options: AskOptions = {}) {
	const turn = options.turn ?? answering();
	const session = options.session ?? fakeSession(turn);
	const ctx = makeCtx(session, options.settings);
	if (options.native) setNative(ctx.shell, true);
	const controller = track(new BtwController(ctx));
	await controller.start(options.question ?? "Question?", options.images);
	await drain();
	return { ctx, controller, turn, session };
}

/** Runs `body` with a disk-backed session manager in a temp directory, cleaned up afterwards. */
async function withManager(body: (manager: SessionManager) => Promise<void>): Promise<void> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-btw-"));
	const manager = SessionManager.create(directory, directory);
	try {
		await body(manager);
	} finally {
		await manager.flush();
		await fs.rm(directory, { recursive: true, force: true });
	}
}

const screenshot: ImageContent = { type: "image", data: "c2NyZWVuc2hvdA==", mimeType: "image/png" };
const picture: ImageContent = {
	...screenshot,
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
};
const imageQuestion = 'Explain <IMG id="1" size="1x1" path="/private/paste.png"/> please';

/** Controllers a test created; each is disposed after it. */
const controllers: BtwController[] = [];
function track(controller: BtwController): BtwController {
	controllers.push(controller);
	return controller;
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const controller of controllers.splice(0)) await controller.dispose();
});

function nativeWorkspace() {
	let mounted: NativeWorkspaceSurface | undefined;
	const adapter: BtwWorkspaceAdapter = {
		async open(create) {
			mounted ??= create(
				() => adapter.close(),
				() => 24,
				() => 100,
				() => true,
			);
			return true;
		},
		close() {
			mounted?.dispose?.();
			mounted?.surface.dispose();
			mounted = undefined;
		},
	};
	return { adapter, pane: () => mounted };
}

describe("BtwController in Tern and durable workspaces", () => {
	const harness = useSessionHarness();
	// A native start repaints whatever still listens for it, settings readers included.
	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});

	it("mounts BTW history as Tern's titled sheet and closes it on Escape with the draft's focus back", async () => {
		const ctx = makeCtx(fakeSession(answering()));
		await using ui = await nativeShell(ctx.shell);
		const controller = track(new BtwController(ctx));
		const before = ctx.shell.focused();

		await controller.start("");
		const overlay = ui.node("overlay");
		expect(overlay.parent).toBe("layer");
		// Nothing to list yet: the palette-sized sheet.
		expect(overlay.p).toEqual({
			role: "omp.overlay.btwHistory",
			anchor: "center",
			size: "md",
			head: "BTW history",
			modal: true,
		});
		const [sheet] = ui.children(overlay);
		expect(sheet?.k).toBe("col");
		expect(sheet?.p.role).toBeUndefined();

		ui.type("\x1b[27u");
		expect(ctx.shell.overlays.open()).toBe(false);
		expect(ctx.shell.focused()).toBe(before);
	});

	it("resumes Main and answers a healthy draft without losing a retired model's unsent draft", async () => {
		const sessionManager = SessionManager.create(harness.cwd, harness.cwd, undefined, { suppressBreadcrumb: true });
		sessionManager.appendMessage({ role: "user", content: "Main anchor", timestamp: 1 });
		await sessionManager.ensureOnDisk();
		const mock = createMockModel({ responses: [{ content: ["Healthy answer"] }] });
		const { session } = harness.create({
			sessionManager,
			settings: { "title.generator": "tiny" },
			config: { sideStreamFn: mock.stream },
		});
		vi.spyOn(AgentSession.prototype, "generateTitle").mockResolvedValue(null);
		const ctx = { ...makeCtx(session), sessionManager, showError: vi.fn() };
		await using _ui = await nativeShell(ctx.shell);
		const artifacts = sessionManager.getArtifactsDir()!;
		const store = await BtwSessionStore.open(artifacts, harness.cwd);
		const retired = { provider: "retired", id: "old-model" };
		try {
			for (const [index, key] of ["healthy", "retired"].entries()) {
				store.appendEvent({
					version: 1,
					op: "create",
					key,
					title: key,
					createdAt: index + 1,
					anchorLeafId: sessionManager.getLeafId(),
					model: index === 0 ? { provider: session.model!.provider, id: session.model!.id } : retired,
				});
				store.appendEvent({ version: 1, op: "draft", key, text: `${key} question` });
			}
			await store.flush();
		} finally {
			await store.close();
		}
		let mounted: NativeWorkspaceSurface | undefined;
		const controller = new BtwController(ctx, {
			async open(create) {
				mounted = create(
					() => controller.closeView(),
					() => 24,
					() => 100,
					() => true,
				);
				return true;
			},
			close() {
				mounted?.dispose?.();
				mounted?.surface.dispose();
				mounted = undefined;
			},
		});
		try {
			session.recordAgentsPaused([]);
			const tui = tuiSlash({ session, getPausedExitParticipants: () => controller.getPausedExitParticipants() });
			await tui.run("/continue");
			expect(tui.showError).not.toHaveBeenCalled();
			expect(session.hasPausedAgents()).toBe(false);
			expect(await controller.start("")).toBe(true);
			const send = (text: string) =>
				mounted!.surface.focused()!.handlers.onSend!(text, { type: "send", key: "", text });
			expect(nodeText(mounted!.surface.focused()!)).toContain("healthy question");
			send("healthy question");
			await waitFor(() => mounted!.surface.main().some(node => nodeText(node).includes("Healthy answer")));
			expect(mock.calls).toHaveLength(1);
			expect(mounted!.onKey!(keyEvent("tab"))).toBe(true);
			expect(nodeText(mounted!.surface.focused()!)).toContain("retired question");
			expect(ctx.showError).not.toHaveBeenCalled();
			send("retired question");
			await waitFor(() => ctx.showError.mock.calls.length > 0);
			expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("retired/old-model"));
			expect(nodeText(mounted!.surface.focused()!)).toContain("retired question");
			expect(mock.calls).toHaveLength(1);
		} finally {
			await controller.dispose();
		}
		const saved = await BtwSessionStore.readRecords(artifacts, harness.cwd);
		expect(saved.find(record => record.key === "retired")).toMatchObject({
			model: retired,
			draft: "retired question",
			started: false,
		});
	});

	it.each(["Tern", "ANSI"])(
		"keeps consecutive %s quick questions independent when the second finishes first",
		async renderer => {
			const sessionManager = SessionManager.create(harness.cwd, harness.cwd, undefined, {
				suppressBreadcrumb: true,
			});
			sessionManager.appendMessage({ role: "user", content: "Main anchor", timestamp: 1 });
			const release = Promise.withResolvers<void>();
			const mock = createMockModel({
				responses: [
					async () => {
						await release.promise;
						return { content: ["First answer"] };
					},
					{ content: ["Second answer"] },
				],
			});
			const { session } = harness.create({
				sessionManager,
				settings: { "title.generator": "tiny" },
				config: { sideStreamFn: mock.stream },
			});
			vi.spyOn(AgentSession.prototype, "generateTitle").mockResolvedValue(null);
			const ctx = { ...makeCtx(session), sessionManager };
			const released = vi.spyOn(ctx.terminalActivity, "release");
			await using _ui = renderer === "Tern" ? await nativeShell(ctx.shell) : undefined;
			const controller = new BtwController(ctx, { open: async () => false, close() {} });
			try {
				expect(await controller.start("First question")).toBe(true);
				await waitFor(() => mock.calls.length === 1);
				expect(await controller.start(imageQuestion, [picture])).toBe(true);
				await waitFor(() =>
					renderer === "Tern"
						? notesIn(ctx.shell).some(note => note.text().includes("Second answer"))
						: inlineText(ctx.shell).includes("Second answer"),
				);
				const question = _ui ? notesIn(ctx.shell)[1]!.text() : inlineText(ctx.shell);
				expect(question).toMatch(/Explain .*#1 please/);
				expect(question).not.toContain("paste.png");
				if (_ui) expect(_ui.node("image").p.alt).toBe("#1");
				expect(mock.calls[0]!.options?.signal?.aborted).toBe(false);
				release.resolve();
				await waitFor(() => released.mock.calls.length === 2);
				if (renderer === "Tern") {
					const notes = notesIn(ctx.shell);
					expect(notes).toHaveLength(2);
					expect(notes[0]!.text()).toContain("First answer");
					expect(notes[1]!.text()).toContain("Second answer");
				} else {
					expect(inlineText(ctx.shell)).toContain("Second answer");
					expect(inlineText(ctx.shell)).not.toContain("First answer");
				}
			} finally {
				release.resolve();
				await controller.dispose();
			}
			const saved = await BtwSessionStore.readRecords(sessionManager.getArtifactsDir()!, harness.cwd);
			expect(saved.map(record => record.turns.map(turn => [turn.input, turn.replyText]))).toEqual([
				[["First question", "First answer"]],
				[[imageQuestion, "Second answer"]],
			]);
		},
	);

	it("promotes a completed thread while Main and a sibling continue their own turns", async () => {
		const manager = SessionManager.create(harness.cwd, harness.cwd, undefined, { suppressBreadcrumb: true });
		const original = manager.getSessionFile();
		const release = Promise.withResolvers<void>();
		const hold = async () => {
			await release.promise;
			return { content: ["Finished independently"] };
		};
		const side = createMockModel({ responses: [hold, { content: ["Fork answer"] }] });
		const { session, mock } = harness.create({
			sessionManager: manager,
			settings: { "title.generator": "tiny" },
			mock: { responses: [hold] },
			config: { sideStreamFn: side.stream },
		});
		vi.spyOn(AgentSession.prototype, "generateTitle").mockResolvedValue(null);
		const { adapter, pane } = nativeWorkspace();
		let forkFile: string | undefined;
		const ctx = {
			...makeCtx(session),
			sessionManager: manager,
			async handleBtwPromotion(request: BtwPromotionRequest) {
				const result = await session.branchFromBtw(request);
				forkFile = result.sessionFile;
				adapter.close();
				return !result.cancelled;
			},
		};
		await using _ui = await nativeShell(ctx.shell);
		const controller = new BtwController(ctx, adapter);
		const main = session.prompt("Main input");
		try {
			await waitFor(() => mock.calls.length === 1);
			await controller.start("Sibling");
			await waitFor(() => side.calls.length === 1);
			await controller.start("Fork question");
			await waitFor(() => notesIn(ctx.shell).some(note => note.text().includes("Fork answer")));
			notesIn(ctx.shell)[1]!.press("btw-open-thread");
			await waitFor(() => pane() !== undefined);
			pane()!.surface.focused()!.handlers.onSend!("/promote", { type: "send", key: "", text: "/promote" });
			await waitFor(() => forkFile !== undefined && notesIn(ctx.shell).length === 1);
			expect(manager.getSessionFile()).toBe(original);
			expect(session.isStreaming).toBe(true);
			expect(side.calls[0]!.options?.signal?.aborted).toBe(false);
			release.resolve();
			await main;
			await waitFor(() => noteIn(ctx.shell).text().includes("Finished independently"));
			const fork = await SessionManager.open(forkFile!, harness.cwd, undefined, { suppressBreadcrumb: true });
			try {
				const messages = fork
					.buildSessionContext()
					.messages.filter(m => m.role === "user" || m.role === "assistant");
				expect(messageTexts(messages)).toEqual(["Main input", "Fork question", "Fork answer"]);
			} finally {
				await fork.close();
			}
		} finally {
			release.resolve();
			await main;
			await controller.dispose();
		}
	});

	it("parks both quick questions with Main and continues each journal once after reopening", async () => {
		const manager = SessionManager.create(harness.cwd, harness.cwd, undefined, { suppressBreadcrumb: true });
		const mainFile = manager.getSessionFile()!;
		const artifacts = manager.getArtifactsDir()!;
		const release = Promise.withResolvers<void>();
		const progress = async () => {
			await release.promise;
			return { content: ["partial"], stopReason: "stop" as const, stopDetails: { type: "pause_turn" as const } };
		};
		const side = createMockModel({ responses: [progress] });
		const live = harness.create({
			sessionManager: manager,
			settings: { "title.generator": "tiny" },
			mock: { responses: [progress] },
			config: { sideStreamFn: side.stream },
		});
		vi.spyOn(AgentSession.prototype, "generateTitle").mockResolvedValue(null);
		const { adapter, pane } = nativeWorkspace();
		const ctx = { ...makeCtx(live.session), sessionManager: manager };
		await using _ui = await nativeShell(ctx.shell);
		const controller = new BtwController(ctx, adapter);
		const main = live.session.prompt("Main prompt");
		try {
			await waitFor(() => live.mock.calls.length === 1);
			expect(await controller.start("first question")).toBe(true);
			await waitFor(() => side.calls.length === 1);
			noteIn(ctx.shell).press("btw-open-thread");
			await waitFor(() => pane() !== undefined);
			const field = pane()!.surface.focused()!;
			const queued = "/queue later in first";
			field.handlers.onSend!(queued, { type: "send", key: "", text: queued });
			await waitFor(() =>
				pane()!
					.surface.dock()
					.some(node => nodeText(node).includes("later in first")),
			);
			const draft = "draft for first";
			field.handlers.onEdit!({ type: "edit", from: 0, to: 0, key: "", len: 0, cursor: draft.length, text: draft });
			controller.closeView();
			const screen = createInteractiveModeContext();
			const pause = tuiSlash({
				session: live.session,
				shell: screen.shell,
				async shutdownWhilePaused() {
					await live.session.disposeForPausedExit(controller.getPausedExitParticipants());
					return true;
				},
			});
			const done = pause.run("/pause");
			const term = attachTerminal(screen);
			try {
				await waitFor(() => agentPauseGate.paused);
				expect(await controller.start("second question")).toBe(true);
				expect(agentPauseGate.ready).toBe(false);
				release.resolve();
				await waitFor(() => agentPauseGate.ready && agentPauseGate.modelWaiterCount === 3);
				term.press("q");
				await done;
				expect(pause.showError).not.toHaveBeenCalled();
			} finally {
				term.dispose();
			}
			await main;
			expect(side.calls).toHaveLength(1);
		} finally {
			release.resolve();
			await controller.dispose();
			agentPauseGate.resume();
		}
		const threads = await BtwSessionStore.readRecords(artifacts, harness.cwd);
		expect(threads.map(thread => thread.trailingMessages?.map(message => message.role) ?? [])).toEqual([
			["user", "assistant"],
			[],
		]);
		expect(threads[0]!.trailingMessages?.at(-1)).toMatchObject({ stopDetails: { type: "pause_turn" } });
		expect(threads.map(thread => thread.draft)).toEqual(["later in first\n\ndraft for first", ""]);
		const again = await SessionManager.open(mainFile, harness.cwd, undefined, { suppressBreadcrumb: true });
		const resumeReply = Promise.withResolvers<void>();
		const mid = createMockModel({
			handler: async () => {
				await resumeReply.promise;
				return { content: ["more"], stopReason: "stop", stopDetails: { type: "pause_turn" } };
			},
		});
		const next = harness.create({
			sessionManager: again,
			settings: { "title.generator": "tiny" },
			messages: again.buildSessionContext().messages,
			config: { sideStreamFn: mid.stream },
		});
		const resumedCtx = { ...makeCtx(next.session), sessionManager: again };
		setNative(resumedCtx.shell, true);
		const owner = new BtwController(resumedCtx, adapter);
		await owner.placeNotes();
		const continuing = owner.getPausedExitParticipants()[0]!.continuePaused();
		try {
			await waitFor(() => mid.calls.length === 2);
			expect(notesIn(resumedCtx.shell).map(note => note.menu.includes("btw-stop"))).toEqual([true, true]);
			agentPauseGate.pause();
			resumeReply.resolve();
			await waitFor(() => agentPauseGate.ready && agentPauseGate.modelWaiterCount === 2);
			await next.session.disposeForPausedExit(owner.getPausedExitParticipants());
			expect(agentPauseGate.modelWaiterCount).toBe(0);
		} finally {
			resumeReply.resolve();
			await owner.dispose();
			agentPauseGate.resume();
			await continuing;
		}
		const reopened = await SessionManager.open(mainFile, harness.cwd, undefined, { suppressBreadcrumb: true });
		const answers = createMockModel({ handler: () => ({ content: ["finished"] }) });
		const { session, mock } = harness.create({
			sessionManager: reopened,
			settings: { "title.generator": "tiny" },
			messages: reopened.buildSessionContext().messages,
			mock: { responses: [{ content: ["Main done"] }] },
			config: { sideStreamFn: answers.stream },
		});
		const cold = track(new BtwController({ ...makeCtx(session), sessionManager: reopened }, adapter));
		const tui = tuiSlash({ session, getPausedExitParticipants: () => cold.getPausedExitParticipants() });
		expect(answers.calls).toHaveLength(0);
		await tui.run("/continue");
		expect(tui.showError).not.toHaveBeenCalled();
		expect(session.hasPausedAgents()).toBe(false);
		expect(mock.calls.map(call => messageTexts(call.context.messages))).toEqual([["Main prompt", "partial"]]);
		expect(
			answers.calls.map(call =>
				messageTexts(call.context.messages.filter(m => m.role === "user" || m.role === "assistant")),
			),
		).toEqual(
			expect.arrayContaining([
				["Main prompt", "first question", "partial", "more"],
				["Main prompt", "second question", "more"],
			]),
		);
		await tui.run("/continue");
		expect(answers.calls).toHaveLength(2);
	});

	it("interrupts every quick question on normal close and lets the reopened pane retry just its own request", async () => {
		const manager = SessionManager.create(harness.cwd, harness.cwd, undefined, { suppressBreadcrumb: true });
		manager.appendMessage({ role: "user", content: "Main anchor", timestamp: 1 });
		const file = manager.getSessionFile()!;
		const artifacts = manager.getArtifactsDir()!;
		const liveSide = createMockModel({ handler: () => ({ delayMs: 30_000 }) });
		const live = harness.create({
			sessionManager: manager,
			settings: { "title.generator": "tiny" },
			config: { sideStreamFn: liveSide.stream },
		});
		vi.spyOn(AgentSession.prototype, "generateTitle").mockResolvedValue(null);
		const { adapter, pane } = nativeWorkspace();
		const ctx = { ...makeCtx(live.session), sessionManager: manager };
		await using _ui = await nativeShell(ctx.shell);
		const controller = new BtwController(ctx, adapter);
		const send = (text: string) => pane()!.surface.focused()!.handlers.onSend!(text, { type: "send", key: "", text });
		try {
			expect(await controller.start("earlier")).toBe(true);
			await waitFor(() => liveSide.calls.length === 1);
			noteIn(ctx.shell).press("btw-open-thread");
			await waitFor(() => pane() !== undefined);
			send("/queue pending follow-up");
			await waitFor(() =>
				pane()!
					.surface.dock()
					.some(node => nodeText(node).includes("pending follow-up")),
			);
			expect(await controller.start("latest")).toBe(true);
			await waitFor(() => liveSide.calls.length === 2);
			controller.closeView();
			await controller.flush();
			expect(liveSide.calls.map(call => call.options?.signal?.aborted)).toEqual([false, false]);
		} finally {
			await controller.dispose();
			await live.session.dispose();
		}
		const saved = await BtwSessionStore.readRecords(artifacts, harness.cwd);
		expect(saved.map(thread => thread.draft)).toEqual(["pending follow-up", ""]);
		for (const thread of saved) {
			expect(thread.trailingMessages?.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
		}
		const reopened = await SessionManager.open(file, harness.cwd, undefined, { suppressBreadcrumb: true });
		const answers = createMockModel({ responses: [{ content: ["first retry"] }, { content: ["second retry"] }] });
		const { session } = harness.create({
			sessionManager: reopened,
			settings: { "title.generator": "tiny" },
			messages: reopened.buildSessionContext().messages,
			config: { sideStreamFn: answers.stream },
		});
		const coldCtx = { ...makeCtx(session), sessionManager: reopened };
		setNative(coldCtx.shell, true);
		const cold = track(new BtwController(coldCtx, adapter));
		await cold.placeNotes();
		expect(await cold.getPausedExitParticipants()[0]!.continuePaused()).toEqual({
			continued: 0,
			skipped: [],
			complete: true,
		});
		const notes = notesIn(coldCtx.shell);
		notes[0]!.press("btw-open-thread");
		await waitFor(() => pane() !== undefined);
		expect(answers.calls).toHaveLength(0);
		expect(nodeText(pane()!.surface.focused()!)).toContain("pending follow-up");
		expect(pane()!.onKey!(keyEvent("f5"))).toBe(true);
		await waitFor(() =>
			pane()!
				.surface.main()
				.some(node => nodeText(node).includes("first retry")),
		);
		expect(nodeText(pane()!.surface.focused()!)).toContain("pending follow-up");
		notes[1]!.press("btw-open-thread");
		await waitFor(() =>
			pane()!
				.surface.main()
				.some(node => nodeText(node).includes("latest")),
		);
		const transcript = pane()!.surface.main();
		const retry = transcript.map(root => findNode(root, node => node.props().title === "Retry")).find(Boolean);
		expect(retry).toBeDefined();
		const retryPath = pathTo(transcript, retry!);
		expect(bubbleEvent(retryPath, { type: "action", key: keypathOf(retryPath), act: "retry", mods: [] })).toBe(true);
		await waitFor(() =>
			pane()!
				.surface.main()
				.some(node => nodeText(node).includes("second retry")),
		);
		expect(answers.calls.map(call => messageTexts(call.context.messages.filter(m => m.role === "user")))).toEqual([
			["earlier"],
			["latest"],
		]);
		await cold.dispose();
		const retried = await BtwSessionStore.readRecords(artifacts, harness.cwd);
		expect(retried.map(thread => thread.turns.map(turn => [turn.input, turn.replyText]))).toEqual([
			[["earlier", "first retry"]],
			[["latest", "second retry"]],
		]);
		expect(retried[0]?.draft).toBe("pending follow-up");
	});

	it("returns an interrupted quick question to its own draft before the first turn was recorded", async () => {
		const manager = SessionManager.create(harness.cwd, harness.cwd, undefined, { suppressBreadcrumb: true });
		manager.appendMessage({ role: "user", content: "Main anchor", timestamp: 1 });
		const initializing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const side = createMockModel();
		const { session } = harness.create({
			sessionManager: manager,
			config: {
				sideStreamFn: side.stream,
				preparedExtensions: [
					{
						path: "held",
						resolvedPath: "held",
						error: null,
						factory: api => {
							api.on("session_start", async () => {
								initializing.resolve();
								await release.promise;
							});
						},
					},
				],
			},
		});
		const { adapter } = nativeWorkspace();
		const controller = new BtwController({ ...makeCtx(session), sessionManager: manager }, adapter);
		try {
			expect(await controller.start("unsent quick", [screenshot])).toBe(true);
			await initializing.promise;
			expect(controller.handleCancel()).toBe(true);
		} finally {
			release.resolve();
			await controller.dispose();
		}
		expect(side.calls).toHaveLength(0);
		const saved = await BtwSessionStore.readRecords(manager.getArtifactsDir()!, harness.cwd);
		expect(saved[0]).toMatchObject({ draft: "unsent quick", draftImages: [screenshot], turns: [] });
	});

	it("streams a durable quick answer in Main and reopens its saved thread from the card without taking the Main composer", async () => {
		using temp = TempDir.createSync("@pi-btw-thread-note-");
		const cwd = temp.path();
		const auth = createInMemoryAuthStorage();
		const registry = new ModelRegistry(auth, path.join(cwd, "models.yml"));
		auth.keys.setRuntime("anthropic", "test-key");
		const releaseReply = Promise.withResolvers<void>();
		const lookup: AgentTool = {
			name: "web_search",
			label: "Search",
			description: "Search the fixture",
			approval: "read",
			parameters: type({ query: "string" }),
			async execute() {
				await releaseReply.promise;
				return { content: [{ type: "text", text: "Lookup done" }] };
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "lookup", name: lookup.name, arguments: { query: "topic" } }] },
				{ content: ["The original side answer"] },
				{ content: ["The same topic continued"] },
			],
		});
		const sessionManager = SessionManager.create(cwd, cwd, undefined, { suppressBreadcrumb: true });
		sessionManager.appendMessage({ role: "user", content: "Main anchor", timestamp: 1 });
		const main = new AgentSession({
			agent: new Agent({
				initialState: { model: registry.find("anthropic", "claude-sonnet-4-5")!, tools: [lookup] },
			}),
			toolRegistry: new Map([[lookup.name, lookup]]),
			builtInToolNames: new Set([lookup.name]),
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"title.generator": "tiny",
			}),
			modelRegistry: registry,
			sideStreamFn: mock.stream,
		});
		vi.spyOn(AgentSession.prototype, "generateTitle").mockResolvedValue(null);
		const ctx = { ...makeCtx(main), sessionManager };
		await using _ui = await nativeShell(ctx.shell);
		let mounted: NativeWorkspaceSurface | undefined;
		const adapter: BtwWorkspaceAdapter = {
			async open(create) {
				mounted ??= create(
					() => adapter.close(),
					() => 24,
					() => 100,
					() => true,
				);
				return true;
			},
			close() {
				const view = mounted;
				mounted = undefined;
				view?.dispose?.();
				view?.surface.dispose();
			},
		};
		let controller = new BtwController(ctx, adapter);
		try {
			expect(await controller.start("First side question?")).toBe(true);
			expect(inlineText(ctx.shell)).toBe("");
			const note = noteIn(ctx.shell);
			expect(note.menu).toContain("btw-stop");
			expect(note.clicks("btw-focus")).toEqual([]);
			note.press("btw-fold");
			note.press("btw-expand");
			expect(controller.isFocused()).toBe(false);
			expect(controller.handlesOpenThreadKey()).toBe(false);
			expect(controller.handleEscape()).toBe(false);

			await waitFor(() => note.text().includes("WEB_SEARCH"));
			releaseReply.resolve();
			await waitFor(() => note.text().includes("The original side answer") && !note.menu.includes("btw-stop"));
			expect(note.text()).not.toContain("WEB_SEARCH");
			await controller.dispose();
			ctx.shell.transcript.clear();
			const store = await BtwSessionStore.open(sessionManager.getArtifactsDir()!, cwd);
			try {
				const journal = store.getSessionManager(store.getRecords()[0]!.key);
				journal.appendMessage({ role: "user", content: "An empty reply", timestamp: Date.now() });
				journal.appendMessage(assistantMessage("Cancelled fragment", { stopReason: "aborted" }));
				journal.appendMessage(assistantMessage("  "));
				await store.flush();
			} finally {
				await store.close();
			}

			controller = new BtwController(ctx, adapter);
			await controller.placeNotes();
			const saved = noteIn(ctx.shell);
			expect(saved.folded).toBe(true);
			saved.press("btw-expand");
			expect(saved.text()).toContain("The original side answer");
			expect(controller.isFocused()).toBe(false);
			expect(saved.menu).toContain("btw-open-thread");
			saved.press("btw-open-thread");
			await waitFor(
				() => mounted?.surface.main().some(node => nodeText(node).includes("The original side answer")) === true,
			);
			expect(mock.calls).toHaveLength(2);
			expect(saved.text()).toContain("An empty reply");
			expect(mounted!.surface.main().some(node => nodeText(node).includes("Cancelled fragment"))).toBe(true);
			const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
			expect(mounted!.onKey!(keyEvent("alt+c"))).toBe(true);
			expect(copy).toHaveBeenCalledWith("The original side answer");
			await drain();
			saved.press("btw-copy");
			expect(copy).toHaveBeenNthCalledWith(2, "The original side answer");
			const followUp = "Follow up from the pane";
			mounted!.surface.focused()?.handlers.onSend?.(followUp, { type: "send", key: "", text: followUp });
			await waitFor(() => saved.text().includes("The same topic continued") && !saved.menu.includes("btw-stop"));
			// A durable thread can be copied, but does not take Main's composer or bypass its handoff flow.
			expect(saved.clicks("btw-reply")).toEqual([]);
			expect(saved.clicks("btw-steer")).toEqual([]);
			expect(saved.menu).not.toContain("btw-steer");
			expect(saved.menu).toContain("btw-copy-conversation");
			saved.press("btw-copy-conversation");
			expect(copy.mock.calls[2]?.[0]).toContain("The original side answer");
			expect(copy.mock.calls[2]?.[0]).toContain("The same topic continued");
			expect(sessionManager.getBranch().filter(entry => entry.type === "message")).toHaveLength(1);
			expect(mock.calls).toHaveLength(3);
		} finally {
			releaseReply.resolve();
			await controller.dispose();
			await main.dispose();
			auth.close();
		}
	});
});

describe("BtwController", () => {
	it("opens history without a model request, returning focus to whichever prompt holds it when it closes", async () => {
		const turn = answering();
		const ctx = makeCtx(fakeSession(turn));
		const mountAsk = (): UiNode => {
			ctx.shell.dock.slot("ask").set(() => jsx("col", { role: "omp.overlay.approval" }));
			return ctx.shell.dock.slot("ask").view() as UiNode;
		};
		const controller = track(new BtwController(ctx));

		// A prompt that held the keys before the sheet opened gets them back.
		const before = mountAsk();
		ctx.shell.focus(before);
		await controller.start("   ");
		expect(turn).not.toHaveBeenCalled();
		expect(controller.hasActiveRequest()).toBe(false);
		const first = historySheet(ctx.shell);
		expect(ctx.shell.focused()).toBe(first.overlay);
		first.press("escape");
		expect(first.closed).toBe(true);
		expect(ctx.shell.focused()).toBe(before);

		// A prompt that asks for the keys while the full-screen sheet hides it waits for the sheet
		// to close, then keeps them (#21573: keys went to the hidden prompt, stranding the sheet).
		await controller.start("");
		const second = historySheet(ctx.shell);
		const during = mountAsk();
		ctx.shell.focus(during);
		expect(ctx.shell.focused()).toBe(second.overlay);
		second.press("escape");
		expect(second.closed).toBe(true);
		expect(ctx.shell.focused()).toBe(during);
	});

	it("refuses a second question without cancelling a running request viewed in history", async () => {
		const { pending, turn } = held();
		const { controller } = await ask({ turn, question: "First?" });
		await controller.start("");
		expect(await controller.start("Second?")).toBe(false);

		expect(turn).toHaveBeenCalledTimes(1);
		expect(turn.mock.calls[0]?.[0].signal?.aborted).toBe(false);
		pending.resolve(reply("first"));
		await drain();
		await controller.start("Third?");
		expect(turn).toHaveBeenCalledTimes(2);
	});

	it("cancels a running answer on Escape and dismisses the terminal box on the next Escape", async () => {
		const { pending, turn } = held();
		const { ctx, controller } = await ask({ turn });
		const slot = ctx.shell.dock.slot("btw");
		expect(slot.occupied()).toBe(true);
		expect(controller.handleEscape()).toBe(true);
		expect(turn.mock.calls[0]?.[0].signal?.aborted).toBe(true);
		expect(slot.occupied()).toBe(true);
		expect(controller.hasActiveRequest()).toBe(true);
		expect(controller.handleEscape()).toBe(true);
		expect(slot.occupied()).toBe(false);
		expect(controller.hasActiveRequest()).toBe(false);
		pending.resolve(reply("Late answer"));
		await drain();
	});

	it("shows a pasted picture in the Tern note and keeps its path out of the folded topic", async () => {
		const ctx = makeCtx(fakeSession(answering()));
		await using ui = await nativeShell(ctx.shell);
		const controller = track(new BtwController(ctx));
		await controller.start(imageQuestion, [picture]);
		await drain();
		const note = noteIn(ctx.shell);
		expect(note.text()).toMatch(/Explain .*#1 please/);
		expect(note.text()).not.toContain("paste.png");
		expect(ui.node("image").p).toMatchObject({ w: 1, h: 1 });
		note.press("btw-fold");
		expect(note.text()).toMatch(/Explain .*#1 please/);
		expect(note.text()).not.toContain("paste.png");
	});

	it("toggles the preview on an existing Tern note without losing the label", async () => {
		const ctx = makeCtx(fakeSession(answering()), { "terminal.showImages": false });
		await using ui = await nativeShell(ctx.shell);
		const controller = track(new BtwController(ctx));
		await controller.start(imageQuestion, [picture]);
		await drain();
		expect(noteIn(ctx.shell).text()).toMatch(/Explain .*#1 please/);
		expect(() => ui.node("image")).toThrow("No image");
		ctx.setShowImages(true);
		expect(ui.node("image").p).toMatchObject({ w: 1, h: 1 });
		ctx.setShowImages(false);
		expect(() => ui.node("image")).toThrow("No image");
		expect(noteIn(ctx.shell).text()).toMatch(/Explain .*#1 please/);
	});

	it("keeps a pasted image with its follow-up in the Tern note and history reader", async () => {
		const ctx = makeCtx(fakeSession(answering()));
		await using ui = await nativeShell(ctx.shell);
		const controller = track(new BtwController(ctx));
		await controller.start("Original?");
		await drain();
		const note = noteIn(ctx.shell);
		note.press("btw-focus");
		expect(await controller.submitFollowUp("Compare [Image #1]", [picture])).toBe(true);
		await drain();

		const checkTurns = (role: string) => {
			const opening = ui.node("col", "turn-0");
			const followUp = ui.node("col", "turn-1");
			expect(followUp.p.role).toBe(role);
			expect(ui.children(opening).some(child => child.p.role === "omp.user.images")).toBe(false);
			const [question, previews] = ui.children(followUp);
			const spans = question?.p.spans as readonly { t: string }[] | undefined;
			expect(spans?.map(span => span.t).join("") ?? question?.p.text).toMatch(/^Compare .*#1$/);
			expect(previews?.c).toContain(ui.node("image").id);
		};
		checkTurns("omp.btw.aside.turn");
		note.press("btw-fold");
		note.press("btw-history");
		checkTurns("omp.btw.turn");
		ctx.setShowImages(false);
		expect(() => ui.node("image")).toThrow("No image");
		ctx.setShowImages(true);
		checkTurns("omp.btw.turn");
	});

	it("shows the answer's image in the Tern note and history reader", async () => {
		const turn = answering(`Look:\n\n<img src="data:image/png;base64,${picture.data}" alt="shot">`);
		const ctx = makeCtx(fakeSession(turn, { sessionManager: { getCwd: () => os.tmpdir() } }));
		await using ui = await nativeShell(ctx.shell);
		const controller = track(new BtwController(ctx));
		await controller.start("Show me?");
		await drain();
		// Reading a node renders the note, which starts the load.
		ui.node("col", "turn-0");
		await figureWorkSettled();
		expect(ui.node("image").p).toMatchObject({ alt: "shot", w: 1, h: 1 });
		const note = noteIn(ctx.shell);
		note.press("btw-fold");
		expect(() => ui.node("image")).toThrow("No image");
		note.press("btw-history");
		ui.node("col", "turn-0");
		await figureWorkSettled();
		expect(ui.node("image").p).toMatchObject({ alt: "shot", w: 1, h: 1 });
	});

	it("fits multiple terminal previews in the rows left below the answer", async () => {
		const data = await new Bun.Image(Buffer.from(picture.data, "base64")).resize(320, 320).png().toBase64();
		const large = { ...picture, data };
		const { ctx } = await ask({
			question: `${imageQuestion} [Image #2]`,
			images: [large, large],
		});
		const panel = ctx.shell.dock.slot("btw").view();
		if (!isUiNode(panel)) throw new Error("Expected a mounted /btw panel");
		const capabilities = () => KITTY;
		const placeholders = signal(false);
		const images = driverImages(new TerminalImages({ capabilities, placeholders }), capabilities);
		const env = staticEnvironment(currentTheme(), { images });
		const natural = paintNode(env, panel, 100);
		expect(natural.fittable).toBe(true);
		expect(natural.rows.at(-1)).toContain("\x1b_Ga=p");
		const plain = paintNode(staticEnvironment(currentTheme()), panel, 100).rows;
		expect(plain.join("\n").match(/#1/g)).toHaveLength(1);
		const height = plain.length + 6;
		const fitted = paintNode(env, panel, 100, height).rows;
		expect(fitted.length).toBeLessThanOrEqual(height);
		expect(fitted.slice(0, plain.length).join("\n")).toBe(plain.join("\n"));
		// Kitty places each row separately. Count the starts of the two pictures.
		expect(fitted.filter((row, i) => fitted[i - 1] === "" && row.includes("\x1b_Ga=p"))).toHaveLength(2);
		expect(paintNode(env, panel, 100, plain.length + 1).rows).toEqual(plain);
		placeholders.set(true);
		const grid = paintNode(env, panel, 100, height).rows;
		expect(grid.length).toBeLessThanOrEqual(height);
		expect(grid.slice(plain.length).join("")).toContain(KITTY_PLACEHOLDER);
	});

	it("draws the answer's images and SVG fences on whole rows below the terminal box", async () => {
		const { ctx } = await ask({
			turn: answering(
				`Before\n\n<img src="data:image/png;base64,${picture.data}" alt="shot">\n\n` +
					'```svg\n<svg viewBox="0 0 80 32"><rect width="80" height="32"/></svg>\n```\n\nAfter',
			),
		});
		const panel = ctx.shell.dock.slot("btw").view();
		if (!isUiNode(panel)) throw new Error("Expected a mounted /btw panel");
		const capabilities = () => KITTY;
		const images = driverImages(new TerminalImages({ capabilities }), capabilities);
		const env = staticEnvironment(currentTheme(), { images });
		paintNode(env, panel, 100);
		await figureWorkSettled();
		const rows = paintNode(env, panel, 100).rows;
		const text = rows.join("\n");
		expect(text).not.toContain("<img");
		expect(text).not.toContain("<svg");
		expect(text).toContain("▣ shot");
		expect(text).toContain("After");
		const box = rows.findIndex(row => row.includes("╰"));
		const pictures = rows.flatMap((row, at) => (row.includes("\x1b_Ga=p") && rows[at - 1] === "" ? [at] : []));
		expect(pictures).toHaveLength(2);
		expect(pictures[0]).toBeGreaterThan(box);
	});

	it("keeps labels compact without graphics, with previews hidden and in terminal history", async () => {
		const { ctx, controller } = await ask({ question: `${imageQuestion} [Image #2]`, images: [picture] });
		const panel = ctx.shell.dock.slot("btw").view();
		if (!isUiNode(panel)) throw new Error("Expected a mounted /btw panel");
		const capabilities = signal<typeof KITTY>({ ...KITTY, images: null });
		const images = driverImages(new TerminalImages({ capabilities }), capabilities);
		const env = staticEnvironment(currentTheme(), { images });
		const plain = paintNode(staticEnvironment(currentTheme()), panel, 100).rows;
		expect(paintNode(env, panel, 100).rows).toEqual(plain);
		capabilities.set(KITTY);
		ctx.setShowImages(false);
		expect(paintNode(env, panel, 100).rows).toEqual(plain);
		ctx.setShowImages(true);
		expect(paintNode(env, panel, 100).rows.at(-1)).toContain("\x1b_Ga=p");
		const inline = inlineText(ctx.shell);
		await controller.start("");
		for (const text of [inline, historySheet(ctx.shell).text(120)]) {
			expect(text).toContain("[Image #2]");
			expect(text).not.toContain("paste.png");
		}
	});

	for (const native of [true, false]) {
		it(`streams thinking ${native ? "into the Tern note" : "into the inline panel"} and keeps it above the answer`, async () => {
			const { pending, turn } = held();
			const { ctx } = await ask({ turn, native });
			const shown = () => (native ? noteIn(ctx.shell).text() : inlineText(ctx.shell, 120));
			turn.mock.calls[0]?.[0].onThinkingDelta?.("Weighing ");
			turn.mock.calls[0]?.[0].onThinkingDelta?.("options.");
			expect(shown()).toContain("Weighing options.");
			pending.resolve(reply("Because."));
			await drain();
			expect(shown()).toMatch(/Weighing options\.[^]*Because\./);
		});
	}

	it("in Tern answers in a transcript note; a click points the composer at it, Esc points it back without cancelling", async () => {
		const { pending, turn } = held();
		const { ctx, controller } = await ask({ turn, native: true });
		// Neither the dock panel nor a sheet: the answer streams in the transcript.
		expect(ctx.shell.dock.slot("btw").occupied()).toBe(false);
		expect(ctx.shell.overlays.open()).toBe(false);
		const note = noteIn(ctx.shell);
		turn.mock.calls[0]?.[0].onTextDelta?.("Because streaming.");
		expect(note.text()).toContain("Because streaming.");
		expect(note.menu).not.toContain("btw-copy");
		expect(note.clicks("btw-copy")).toEqual([]);

		expect(controller.hasActiveRequest()).toBe(false);
		// Only the head takes the click: one in the answer (reading, selecting) leaves the composer alone.
		expect(note.clicks("btw-focus")).toEqual(["omp.btw.aside.head"]);
		note.press("btw-focus");
		expect(controller.isFocused()).toBe(true);
		expect(note.outside).toBe("btw-blur");
		expect(note.clicks("btw-focus")).toEqual(["omp.btw.aside.head"]);
		expect(controller.hasActiveRequest()).toBe(true);
		expect(controller.handleEscape()).toBe(true);
		expect(controller.isFocused()).toBe(false);
		expect(note.outside).toBeUndefined();
		expect(turn.mock.calls[0]?.[0].signal?.aborted).toBe(false);

		// Folding the note it talks to points the composer back too; a click on the line reopens both.
		note.press("btw-focus");
		note.press("btw-fold");
		expect(note.folded).toBe(true);
		expect(controller.isFocused()).toBe(false);
		note.press("btw-expand");
		expect(note.folded).toBe(false);
		expect(controller.isFocused()).toBe(true);

		pending.resolve(reply("Because streaming."));
		await drain();
	});

	it("in Tern lets go of the focused note on a press outside it, however many arrive", async () => {
		const { ctx, controller } = await ask({ native: true });
		const note = noteIn(ctx.shell);
		expect(note.outside).toBeUndefined();
		note.press("btw-focus");
		expect(note.outside).toBe("btw-blur");
		note.press("btw-blur");
		expect(controller.isFocused()).toBe(false);
		expect(note.outside).toBeUndefined();
		// A second press before Tern drew the first one's answer leaves it alone, unlike a click.
		note.press("btw-blur");
		expect(controller.isFocused()).toBe(false);
	});

	it("in Tern sends composer drafts to the clicked note as its follow-ups", async () => {
		const { ctx, controller, turn } = await ask({ native: true });
		const note = noteIn(ctx.shell);
		// Not pointed at the note: nothing to send to.
		expect(await controller.submitFollowUp("More?")).toBe(false);
		note.press("btw-focus");
		expect(await controller.submitFollowUp("More?")).toBe(true);
		await drain();

		expect(turn).toHaveBeenCalledTimes(2);
		expect(turn.mock.calls[1]?.[0].question).toBe("More?");
		// The same note carries the follow-up; no second note.
		expect(notesIn(ctx.shell).map(each => each.block)).toEqual([note.block]);
		expect(note.text()).toContain("More?");
	});

	it("in Tern steers the main chat with a note's whole conversation, once per answer", async () => {
		const prompt = vi.fn(async (_text: string, options?: { onPromptAdmitted?: () => void }) => {
			options?.onPromptAdmitted?.();
			return true;
		});
		const session = fakeSession(answering("Because."), { prompt });
		const { ctx, controller } = await ask({ native: true, session, question: "Why?" });
		const note = noteIn(ctx.shell);
		expect(note.clicks("btw-steer")).toEqual(["omp.btw.aside.tool"]);
		expect(note.menu).toContain("btw-steer");
		note.press("btw-steer");
		note.press("btw-steer");
		await drain();
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(prompt.mock.calls[0]?.[0]).toContain("Q: Why?\n\nA: Because.");
		// Sent as a `btw → main` steer, never as a user prompt that could expand as a command or template.
		expect(prompt.mock.calls[0]?.[1]).toMatchObject({
			customType: BTW_INJECT_MESSAGE_TYPE,
			streamingBehavior: "steer",
		});
		expect(note.menu).not.toContain("btw-steer");
		expect(note.clicks("btw-steer")).toEqual([]);

		// Following up in the same note brings new context, which may steer again with every turn.
		note.press("btw-reply");
		expect(controller.isFocused()).toBe(true);
		expect(await controller.submitFollowUp("And then?")).toBe(true);
		await drain();
		expect(notesIn(ctx.shell)).toHaveLength(1);
		note.press("btw-steer");
		await drain();
		expect(prompt).toHaveBeenCalledTimes(2);
		expect(prompt.mock.calls[1]?.[0]).toContain("Q: Why?\n\nA: Because.\n\nQ: And then?\n\nA: Because.");
	});

	it("copies a Tern note's preceding answer while a follow-up streams", async () => {
		const { pending, turn } = held();
		turn.mockResolvedValueOnce(reply("Finished answer"));
		const { ctx, controller } = await ask({ native: true, turn });
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const note = noteIn(ctx.shell);
		note.press("btw-focus");
		expect(await controller.submitFollowUp("More?")).toBe(true);
		turn.mock.calls[1]![0].onTextDelta?.("Incomplete text");
		expect(note.text()).toContain("Incomplete text");
		expect(note.menu).toContain("btw-copy");
		note.press("btw-copy");
		expect(copy).toHaveBeenCalledWith("Finished answer");
		pending.resolve(reply("Next answer"));
		await drain();
	});

	it("in Tern branches a completed answer from its note's menu, leaving plain b to the composer", async () => {
		const { ctx, controller } = await ask({ native: true });
		const branch = vi.spyOn(controller, "handleBranch");
		expect(controller.handlesBranchKey()).toBe(false);
		const note = noteIn(ctx.shell);
		expect(note.menu).toContain("btw-branch");
		note.press("btw-branch");
		const result = branch.mock.results[0];
		if (result?.type !== "return") throw new Error("expected the branch operation to return a promise");
		expect(await result.value).toBe(true);
		expect(ctx.handleBtwBranch).toHaveBeenCalledTimes(1);
	});

	it("in Tern puts notes back after a rebuild: folded, before the first newer message, only on the shown branch", async () => {
		await withManager(async manager => {
			const ctx = makeCtx(fakeSession(answering()));
			setNative(ctx.shell, true);
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));
			manager.appendMessage({ role: "user", content: "First", timestamp: 1_000 });
			manager.appendMessage(assistantMessage("Reply", { timestamp: 3_000 }));
			manager.appendMessage({ role: "user", content: "Second", timestamp: 5_000 });
			await manager.ensureOnDisk();
			const blocks = manager.getBranch().flatMap(entry => {
				if (entry.type !== "message") return [];
				const block = ctx.present(() => jsx("text", { text: entry.id }));
				ctx.transcriptBlocks.set(entry.message, block);
				return [block];
			});
			const [first] = manager.getBranch();
			const store = await BtwHistoryStore.open(manager.getArtifactsDir()!);
			const asked = (id: string, leafId: string | null, at: number) =>
				store.upsert({ id, leafId, question: id, answer: id, status: "complete", createdAt: at, updatedAt: at });
			await asked("before-all", null, 500);
			await asked("mid-turn", first!.id, 2_000);
			await asked("elsewhere", "a-rewound-entry", 2_500);
			await asked("latest", manager.getLeafId(), 6_000);

			await controller.placeNotes();

			const notes = new Map(notesIn(ctx.shell).map(note => [note.block, note]));
			const order = ctx.shell.transcript
				.blocks()
				.map((block: TranscriptBlock) =>
					isNoteBlock(block) ? notes.get(block)!.text() : blocks.findIndex(each => each === block),
				);
			expect(order).toEqual([
				expect.stringContaining("before-all"),
				0,
				expect.stringContaining("mid-turn"),
				1,
				2,
				expect.stringContaining("latest"),
			]);
			expect(notesIn(ctx.shell).every(note => note.folded)).toBe(true);
		});
	});

	it("shows an error message when no model is configured", async () => {
		const turn = answering();
		const { ctx } = await ask({ session: { model: undefined, runBtwTurn: turn } as unknown as Session });
		expect(turn).not.toHaveBeenCalled();
		expect(ctx.showError).toHaveBeenCalled();
	});

	/** Answer states in which branch and copy are refused; each returns the asked fixture. */
	const refused = {
		running: () => ask({ turn: hanging() }),
		empty: () => ask({ turn: answering("   ") }),
		errored: () => ask({ turn: failing() }),
		cancelled: async () => {
			const fixture = await ask({ turn: hanging() });
			expect(fixture.controller.handleEscape()).toBe(true);
			return fixture;
		},
		"without an originating leaf": async () => {
			const ctx = makeCtx(fakeSession(answering()));
			ctx.setTestLeafId(null);
			const controller = track(new BtwController(ctx));
			await controller.start("Question?");
			await drain();
			return { ctx, controller };
		},
		"after the session leaf moved": async () => {
			const fixture = await ask();
			expect(fixture.controller.canBranch()).toBe(true);
			fixture.ctx.setTestLeafId("leaf-2");
			return fixture;
		},
		// A resumed/branched session keeps the entry id, so only the session id gates the promotion.
		"after the loaded session changed under the same leaf id": async () => {
			const fixture = await ask();
			expect(fixture.controller.canBranch()).toBe(true);
			fixture.ctx.setTestSessionId("session-2");
			return fixture;
		},
		"while the main turn streams": () => ask({ session: fakeSession(answering(), { isStreaming: true }) }),
	};

	it.each<[keyof typeof refused, boolean | undefined]>([
		["running", false],
		["empty", false],
		["errored", undefined],
		["cancelled", undefined],
		["without an originating leaf", true],
		["after the session leaf moved", undefined],
		["after the loaded session changed under the same leaf id", true],
		["while the main turn streams", true],
	])("refuses branch when %s", async (state, branchKey) => {
		const { ctx, controller } = await refused[state]();
		expect(controller.canBranch()).toBe(false);
		if (branchKey !== undefined) expect(controller.handlesBranchKey()).toBe(branchKey);
		expect(await controller.handleBranch()).toBe(false);
		expect(ctx.handleBtwBranch).not.toHaveBeenCalled();
	});

	it.each(["running", "empty", "errored"] as const)("does not copy a %s answer", async state => {
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const { controller } = await refused[state]();
		expect(controller.canCopy()).toBe(false);
		expect(await controller.handleCopy()).toBe(false);
		expect(copy).not.toHaveBeenCalled();
	});

	it("asks the focused subagent session and refuses to branch its answer into main", async () => {
		const mainTurn = answering("Main");
		const focusedTurn = answering("Worker answer");
		const ctx = focus(makeCtx(fakeSession(mainTurn)), focusedSession(focusedTurn));
		const controller = track(new BtwController(ctx));
		await controller.start("What is the worker doing?");
		await drain();

		expect(focusedTurn).toHaveBeenCalledTimes(1);
		expect(mainTurn).not.toHaveBeenCalled();
		expect(controller.canCopy()).toBe(true);
		expect(controller.canBranch()).toBe(false);
		expect(controller.handlesBranchKey()).toBe(false);
		expect(await controller.handleBranch()).toBe(false);
		expect(ctx.handleBtwBranch).not.toHaveBeenCalled();
	});

	it("keeps focused-agent side conversations apart from main history in the shared artifacts directory", async () => {
		await withManager(async manager => {
			const ctx = makeCtx(fakeSession(answering("Main answer")));
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));
			await controller.start("Main question?");
			await drain();
			const artifacts = manager.getArtifactsDir()!;
			focus(ctx, focusedSession(answering("Worker answer"), artifacts));

			await controller.start("");
			expect(historySheet(ctx.shell).text(120)).not.toContain("Main question?");

			await controller.start("Worker question?");
			await drain();
			await controller.flush();
			const questions = async (scope?: string) =>
				(await BtwHistoryStore.open(artifacts, scope)).getRecords().map(record => record.question);
			expect(await questions()).toEqual(["Main question?"]);
			expect(await questions("worker-session")).toEqual(["Worker question?"]);
		});
	});

	it("heads a titled side question with its title while the model answers the full text", async () => {
		await withManager(async manager => {
			const turn = answering("Status answer");
			const ctx = makeCtx(fakeSession(turn));
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));
			const template = "Sitrep template: list milestones and ETAs.";
			await controller.start(template, undefined, "/sitrep");
			await drain();
			await controller.flush();

			expect(turn.mock.calls[0]?.[0].question).toBe(template);
			const saved = (await BtwHistoryStore.open(manager.getArtifactsDir()!)).getRecords();
			expect(saved.map(record => [record.title, record.question])).toEqual([["/sitrep", template]]);
			const inline = inlineText(ctx.shell, 100);
			await controller.start("");
			for (const shown of [inline, historySheet(ctx.shell).text(120)]) {
				expect(shown).toContain("/sitrep");
				expect(shown).not.toContain("Sitrep template");
			}
		});
	});

	it("keeps rendering a focused answer after returning to main, parking follow-ups until re-focus", async () => {
		const { pending, turn } = held();
		const ctx = focus(makeCtx(fakeSession(answering())), focusedSession(turn));
		const controller = track(new BtwController(ctx));
		await controller.start("What is the worker doing?");
		ctx.focusedAgentId = undefined;
		turn.mock.calls[0]?.[0].onTextDelta?.("Streaming ");
		pending.resolve(reply("Streaming worker answer"));
		await drain();

		expect(inlineText(ctx.shell, 120)).toContain("Streaming worker answer");
		expect(controller.canCopy()).toBe(true);
		expect(controller.canFollowUp()).toBe(false);
		expect(controller.canBranch()).toBe(false);
		ctx.focusedAgentId = "Worker";
		expect(controller.canFollowUp()).toBe(true);
	});

	it("keeps a branch in flight visible, refusing to dismiss it or branch again", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { ctx, controller } = await ask();
		ctx.handleBtwBranch = vi.fn(async () => {
			started.resolve();
			await release.promise;
		});
		const first = controller.handleBranch();
		await started.promise;

		expect(controller.canBranch()).toBe(false);
		expect(controller.handlesBranchKey()).toBe(true);
		expect(await controller.handleBranch()).toBe(false);
		expect(inlineText(ctx.shell, 120)).toContain("Branching to chat");
		expect(controller.handleEscape()).toBe(true);
		expect(ctx.shell.dock.slot("btw").occupied()).toBe(true);

		release.resolve();
		expect(await first).toBe(true);
		expect(ctx.handleBtwBranch).toHaveBeenCalledTimes(1);
	});

	it("sends the question's images and branches the sanitized reply without native replay metadata", async () => {
		const message = assistantMessage(
			[
				{
					type: "thinking",
					thinking: "Keep this reasoning.",
					thinkingSignature: "native-signature",
					itemId: "rs_1",
				},
				{ type: "redactedThinking", data: "encrypted-ephemeral-thinking" },
				{ type: "text", text: "raw repeated repeated repeated" },
				{ type: "text", text: "raw duplicate tail" },
			],
			{
				api: "openai-codex-responses",
				provider: "openai-codex",
				model: "gpt-5-codex",
				providerPayload: {
					type: "openaiResponsesHistory",
					provider: "openai-codex",
					dt: true,
					items: [{ type: "reasoning", encrypted_content: "raw-ephemeral-output" }],
				},
			},
		);
		const turn: Turn = vi.fn(async () => ({
			replyText: "sanitized",
			assistantMessage: message,
			messages: [message],
		}));
		const { ctx, controller } = await ask({ turn, images: [screenshot] });
		expect(turn.mock.calls[0]?.[0].images).toEqual([screenshot]);

		expect(controller.canBranch()).toBe(true);
		expect(await controller.handleBranch()).toBe(true);
		expect(ctx.handleBtwBranch).toHaveBeenCalledWith(
			"Question?",
			{
				...message,
				content: [
					{ type: "thinking", thinking: "Keep this reasoning." },
					{ type: "text", text: "sanitized" },
				],
				providerPayload: undefined,
			},
			"leaf-1",
			"session-1",
			[screenshot],
		);
	});

	it("copies the sanitized visible reply text after a complete non-empty reply", async () => {
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const turn: Turn = vi.fn(async args => {
			args.onTextDelta?.("duplicate streaming draft");
			return {
				replyText: "  Visible\tanswer\n\nfrom /btw  ",
				assistantMessage: assistantMessage("raw assistant payload"),
				messages: [],
			};
		});
		const { ctx, controller } = await ask({ turn });
		expect(controller.canCopy()).toBe(true);
		expect(await controller.handleCopy()).toBe(true);
		expect(copy).toHaveBeenCalledWith(replaceTabs("Visible\tanswer\n\nfrom /btw"));
		expect(inlineText(ctx.shell, 100)).toContain("Copied");
	});

	it("does not confirm a superseded panel when the clipboard settles late", async () => {
		const gate = Promise.withResolvers<void>();
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockImplementation(() => gate.promise);
		const { ctx, controller } = await ask({ question: "First?" });
		const copying = controller.handleCopy();
		await controller.start("Second?");
		await drain();
		gate.resolve();
		expect(await copying).toBe(true);
		expect(copy).toHaveBeenCalledTimes(1);
		expect(inlineText(ctx.shell, 100)).not.toContain("Copied");
	});

	it("clears stored branch state on escape and dispose", async () => {
		for (const clear of [
			(controller: BtwController) => expect(controller.handleEscape()).toBe(true),
			(controller: BtwController) => void controller.dispose(),
		]) {
			const { controller } = await ask();
			expect(controller.canBranch()).toBe(true);
			clear(controller);
			expect(controller.canBranch()).toBe(false);
		}
	});

	it("keeps closed answers across resume without changing the main journal or model context", async () => {
		await withManager(async manager => {
			const ctx = makeCtx(fakeSession(answering("Saved side answer")));
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));
			manager.appendMessage({ role: "user", content: "Main task", timestamp: Date.now() });
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			const before = await Bun.file(file).text();
			const leaf = manager.getLeafId();
			await controller.start("Side question");
			await drain();
			controller.handleEscape();
			await controller.flush();
			expect(await Bun.file(file).text()).toBe(before);
			expect(manager.getLeafId()).toBe(leaf);
			expect(JSON.stringify(manager.buildSessionContext().messages)).not.toContain("Saved side answer");
			await controller.dispose();

			const restored = track(new BtwController(ctx));
			await restored.start("");
			const panel = historySheet(ctx.shell);
			const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
			panel.press("c");
			await drain();
			expect(copy).toHaveBeenCalledWith("Saved side answer");
			expect(panel.text(120)).toContain("Copied");
		});
	});

	it("persists cancellation and ignores late output after switching sessions", async () => {
		await withManager(async manager => {
			const { pending, turn } = held();
			const ctx = makeCtx(fakeSession(turn));
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));
			await controller.start("Cancel this");
			const artifacts = manager.getArtifactsDir()!;
			turn.mock.calls[0]?.[0].onTextDelta?.("Partial answer");
			await controller.dispose();
			ctx.sessionManager = SessionManager.inMemory();
			pending.resolve(reply("Late answer"));
			await drain();
			await controller.flush();
			const saved = (await BtwHistoryStore.open(artifacts)).getRecords();
			expect(saved.map(record => [record.answer, record.status])).toEqual([["Partial answer", "cancelled"]]);
			await controller.start("");
			expect(historySheet(ctx.shell).text(100)).not.toContain("Partial answer");
		});
	});
});

describe("BtwController secret names", () => {
	/** `main` and a focused `worker`, each knowing one secret by a name the other's obfuscator does not have. */
	function views(asked: "main" | "worker", native: boolean) {
		const { pending, turn } = held();
		const secrets = {
			main: new SecretObfuscator([], "M".repeat(43)),
			worker: new SecretObfuscator([], "W".repeat(43)),
		};
		const token = secrets[asked].registerNamedSecret(`${asked}-login`, `invented-${asked}-value`);
		const main = Object.assign(fakeSession(turn), { obfuscator: secrets.main });
		const worker = Object.assign(focusedSession(turn), { obfuscator: secrets.worker });
		Object.assign(worker.sessionManager, { getBranch: () => [{ id: "worker-leaf" }] });
		const ctx = makeCtx(main);
		Object.assign(ctx.sessionManager, { getBranch: () => [{ id: "leaf-1" }] });
		if (native) setNative(ctx.shell, true);
		const show = (view: "main" | "worker"): void => {
			if (view === "worker") focus(ctx, worker);
			else Object.assign(ctx, { focusedAgentId: undefined, viewSession: main });
		};
		show(asked);
		return {
			ctx,
			controller: track(new BtwController(ctx)),
			token,
			label: `#${asked}-login`,
			stream: (delta: string) => turn.mock.calls[0]![0].onTextDelta?.(delta),
			finish: (text: string) => pending.resolve(reply(text)),
			switchView: () => show(asked === "main" ? "worker" : "main"),
		};
	}
	const named = (text: string, label: string): number => text.split(label).length - 1;

	for (const asked of ["worker", "main"] as const) {
		for (const surface of ["panel", "note", "history"] as const) {
			it(`keeps ${asked}'s names in the ${surface} when the view switches mid-answer`, async () => {
				const { ctx, controller, token, label, stream, finish, switchView } = views(asked, surface === "note");
				await controller.start(`Use ${token}?`);
				if (surface === "history") await controller.start("");
				const text = (): string =>
					surface === "panel"
						? inlineText(ctx.shell)
						: surface === "note"
							? noteIn(ctx.shell).text()
							: historySheet(ctx.shell).text(90);
				// The question and the answer; the panel and the sheet may name the question once more in their head.
				const inQuestion = named(text(), label);
				expect(inQuestion).toBeGreaterThan(0);

				stream(`First ${token}.`);
				expect(named(text(), label)).toBe(inQuestion + 1);
				switchView();
				stream(` Then ${token}.`);
				expect(named(text(), label)).toBe(inQuestion + 2);
				finish(`First ${token}. Then ${token}. Done.`);
				await drain();
				expect(text()).toContain("Done.");
				expect(named(text(), label)).toBe(inQuestion + 2);
				expect(text()).not.toContain(`invented-${asked}-value`);
			});
		}

		it(`puts ${asked}'s notes back with its names after a rebuild`, async () => {
			const { ctx, controller, token, label, finish } = views(asked, true);
			await controller.start(`Use ${token}?`);
			finish("Done.");
			await drain();
			ctx.shell.transcript.clear();
			expect(notesIn(ctx.shell)).toHaveLength(0);

			await controller.placeNotes();
			expect(noteIn(ctx.shell).text()).toContain(label);
		});
	}

	it("names a revived subagent's secrets from its new session", async () => {
		const { ctx, controller, finish } = views("worker", true);
		const revived = new SecretObfuscator([], "R".repeat(43));
		const token = revived.registerNamedSecret("revived-login", "invented-revived-value");
		await controller.start(`Use ${token}?`);
		finish("Done.");
		await drain();
		expect(noteIn(ctx.shell).text()).not.toContain("#revived-login");

		// Same session id, new session object.
		focus(ctx, Object.assign(focusedSession(answering()), { ...ctx.viewSession, obfuscator: revived }));
		ctx.shell.transcript.clear();
		await controller.placeNotes();
		expect(noteIn(ctx.shell).text()).toContain("#revived-login");
	});
});

describe("BtwController while working", () => {
	type SpanTurnArgs = Parameters<Session["runEphemeralTurn"]>[0];
	type MainPrompt = (text: string, options?: { onPromptAdmitted?: () => void }) => Promise<boolean>;

	/** Main's `prompt`: every send is admitted as a steer. */
	const mainPrompt = () =>
		vi.fn<MainPrompt>(async (_text, options) => {
			options?.onPromptAdmitted?.();
			return true;
		});

	/** The transcript blocks whose text holds `needle`. */
	const transcriptCards = (ctx: InteractiveModeContext, needle: string): string[] =>
		ctx.shell.transcript
			.blocks()
			.map(block => nodeText(block.node))
			.filter(text => text.includes(needle));

	/** The text of the one card holding `needle`. */
	const cardText = (ctx: InteractiveModeContext, needle: string): string => {
		const cards = transcriptCards(ctx, needle);
		expect(cards).toHaveLength(1);
		return cards[0]!;
	};

	/** The tone (rail color) of the card holding `needle`: `success` once its request reached main. */
	const cardTone = (ctx: InteractiveModeContext, needle: string): string | undefined => {
		const find = (node: UiNode): UiNode | undefined =>
			(node.props() as { role?: string }).role === "omp.btw.aside"
				? node
				: node.children().reduce<UiNode | undefined>((hit, child) => hit ?? find(child), undefined);
		const nodes = ctx.shell.transcript.blocks().map(block => block.node);
		const card = nodes.find(node => nodeText(node).includes(needle));
		const aside = card && find(card);
		return (aside?.props() as { tone?: string } | undefined)?.tone;
	};

	/** The first of `parts` each transcript block holds, in order. */
	const order = (ctx: InteractiveModeContext, parts: readonly string[]): (string | undefined)[] =>
		ctx.shell.transcript.blocks().map(block => {
			const text = nodeText(block.node);
			return parts.find(part => text.includes(part));
		});

	/** A plain message as typed while main works. */
	const said = (text: string): BtwSpanMessage => ({ question: text, draft: { text } });

	/** A composer that records what is handed back to it, first in line first. */
	function fakeComposer() {
		let rich: RichText = [];
		return {
			pendingImages: [] as ImageContent[],
			pendingAudios: [],
			pendingAudioLinks: [],
			pendingImageLinks: [] as (string | undefined)[],
			tabIdle: () => flattenRichText(rich).length === 0,
			richText: () => rich,
			setRichText(next: RichText) {
				rich = next;
			},
			text: () =>
				flattenRichText(rich)
					.map(part => (typeof part === "string" ? part : ""))
					.join(""),
		};
	}

	/** Waits (bounded) for the controller's async chain to reach `done`. */
	async function until(done: () => boolean): Promise<void> {
		for (let tick = 0; tick < 1000 && !done(); tick++) await Promise.resolve();
		expect(done()).toBe(true);
	}

	it("steers a held block the moment it closes, once, and keeps status answers and follow-ups to the side topic", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const second = Promise.withResolvers<TurnResult>();
		const turn = vi
			.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise)
			.mockImplementationOnce(() => first.promise)
			.mockImplementationOnce(() => second.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const controller = track(new BtwController(makeCtx(session)));

		expect(await controller.askWhileWorking(said("also add new arrivals to the homepage"))).toBe(true);
		// Sent while the first answer streams: waits for it instead of opening another topic.
		expect(await controller.askWhileWorking(said("how's it going?"))).toBe(true);
		expect(turn).toHaveBeenCalledTimes(1);
		const args = turn.mock.calls[0]![0];

		const block = "<inject>Also add the new arrivals to the homepage.</inject>";
		args.onTextDelta?.(block);
		await until(() => prompt.mock.calls.length === 1);
		// Steered before the answer finished streaming.
		expect(prompt.mock.calls[0]![0]).toBe("Also add the new arrivals to the homepage.");
		args.onTextDelta?.(" Passed on.");
		first.resolve(reply(`${block} Passed on.`));
		await until(() => turn.mock.calls.length === 2);
		// The follow-up replays the first turn: the same topic.
		expect(turn.mock.calls[1]![0].history).toHaveLength(2);

		second.resolve(reply("Going well: the tests are running."));
		await controller.flush();
		await drain();
		// The status answer stays on the side; the block went exactly once.
		expect(prompt).toHaveBeenCalledTimes(1);
	});

	it("shows every thinking delta in an aside card, also those of one millisecond", async () => {
		vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));
		expect(await controller.askWhileWorking(said("how's it going?"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		const args = turn.mock.calls[0]![0];
		args.onThinkingDelta?.("Weighing ");
		args.onThinkingDelta?.("options.");
		expect(noteIn(ctx.shell).text()).toContain("Weighing options.");
		pending.resolve(reply("Fine."));
		await drain();
	});

	it("carries the run's earlier side turns whole, lookups included, at the tail of the next one's context", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi
			.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Still on the tests.")))
			.mockImplementationOnce(() => first.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const controller = track(new BtwController(makeCtx(session)));

		expect(await controller.askWhileWorking(said("did it touch banner.ts yet?"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		const lookup: AssistantMessage = {
			...assistantMessage(""),
			content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "banner.ts" } }],
			stopReason: "toolUse",
		};
		const result: Message = {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text", text: "banner = blue" }],
			isError: false,
			timestamp: 1,
		};
		const answer = assistantMessage("Not yet: it is still blue.");
		first.resolve({
			replyText: "Not yet: it is still blue.",
			assistantMessage: answer,
			messages: [lookup, result, answer],
		});
		await controller.flush();
		await drain();
		expect(await controller.askWhileWorking(said("and now?"))).toBe(true);
		await until(() => turn.mock.calls.length === 2);

		const history = turn.mock.calls[1]![0].history as Message[];
		// The first prompt, its read and result, then its answer: what the first turn saw and said.
		expect(history.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
		expect(JSON.stringify(history[0]!.content)).toContain("did it touch banner.ts yet?");
		expect(history[2]).toMatchObject({ toolCallId: "c1", content: [{ text: "banner = blue" }] });
	});

	it.each(["fails", "is stopped"])(
		"keeps the run's earlier asides in context for every later one after one %s",
		async how => {
			const answered = (text: string): TurnResult => ({ ...reply(text), messages: [assistantMessage(text)] });
			const broken = Promise.withResolvers<TurnResult>();
			const turn = vi
				.fn((_args: SpanTurnArgs) => Promise.resolve(answered("Later answer.")))
				.mockImplementationOnce(() => Promise.resolve(answered("First answer.")))
				.mockImplementationOnce(() => broken.promise);
			const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
			const controller = track(new BtwController(makeCtx(session)));
			const settle = async () => {
				await controller.flush();
				await drain();
			};

			expect(await controller.askWhileWorking(said("first question"))).toBe(true);
			await settle();
			expect(await controller.askWhileWorking(said("broken question"))).toBe(true);
			await until(() => turn.mock.calls.length === 2);
			if (how === "is stopped") controller.handleCancel();
			broken.reject(new Error("overloaded"));
			await settle();
			for (const text of ["third question", "fourth question"]) {
				expect(await controller.askWhileWorking(said(text))).toBe(true);
				await settle();
			}

			expect(turn).toHaveBeenCalledTimes(4);
			const seen = turn.mock.calls.map(([args]) => JSON.stringify(args.history));
			for (const context of [seen[2]!, seen[3]!]) {
				expect(context.split("first question")).toHaveLength(2);
				expect(context).toContain("First answer.");
				expect(context).toContain("broken question");
			}
			expect(seen[3]!.split("third question")).toHaveLength(2);
		},
	);

	it("when main finishes first, cancels an undecided turn and replays it, then the queued messages, to main in order", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const controller = track(new BtwController(makeCtx(session)));

		expect(await controller.askWhileWorking(said("also add new arrivals"))).toBe(true);
		expect(await controller.askWhileWorking(said("and make it blue"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);

		controller.endWorkingSpan("finished");
		expect(turn.mock.calls[0]![0].signal?.aborted).toBe(true);
		await until(() => prompt.mock.calls.length === 2);
		expect(prompt.mock.calls.map(([text]) => text)).toEqual(["also add new arrivals", "and make it blue"]);
		await controller.flush();
		await drain();
		// The queued message went to main, not to another side turn.
		expect(turn).toHaveBeenCalledTimes(1);
	});

	it("when main finishes after the turn's block went, stops the turn and replays nothing", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const controller = track(new BtwController(makeCtx(session)));

		expect(await controller.askWhileWorking(said("also add new arrivals"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		turn.mock.calls[0]![0].onTextDelta?.("<inject>Also add new arrivals.</inject>");
		await until(() => prompt.mock.calls.length === 1);

		// Its request already went; what is left is prose nobody can stop once main yields.
		controller.endWorkingSpan("finished");
		expect(turn.mock.calls[0]![0].signal?.aborted).toBe(true);
		pending.resolve(reply("<inject>Also add new arrivals.</inject> Passed on."));
		await controller.flush();
		await drain();
		expect(prompt).toHaveBeenCalledTimes(1);
	});

	it("draws a message's answer as a card behind a rail, not the /btw panel or a note, showing what went to the agent", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("also add new arrivals"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		turn.mock.calls[0]![0].onTextDelta?.("<inject>Also add the new arrivals.</inject>");
		await until(() => prompt.mock.calls.length === 1);
		consumeQueued(session);
		await drain();
		pending.resolve(reply("<inject>Also add the new arrivals.</inject> Passing it on."));
		await controller.flush();
		await drain();

		expect(ctx.showStatus).not.toHaveBeenCalledWith(expect.stringContaining("answer ready"), expect.anything());
		expect(notesIn(ctx.shell)).toHaveLength(1);
		const card = cardText(ctx, "also add new arrivals");
		expect(card).toContain("Passing it on.");
		expect(card).toContain("Also add the new arrivals.");
		expect(card).toContain("Passed to the agent");
		expect(card).not.toContain("<inject>");
		// The request shows once, in this block: main's transcript hides the message that carries it.
		// Persisted as shown, so a rebuild that drops this card still shows the request; drawn once while it is on screen.
		expect(prompt.mock.calls[0]![1]).toMatchObject({ customType: BTW_INJECT_MESSAGE_TYPE, display: true });
		// Every row sits behind the rail; the head names it an aside, with the theme's aside glyph.
		for (const row of card.split("\n")) expect(row.startsWith("▎")).toBe(true);
		expect(card.split("\n")[0]).toContain(`${currentTheme().symbols.symbol("btw.aside")} aside`);
		// Its request reached main: the rail takes the success tone.
		expect(cardTone(ctx, "also add new arrivals")).toBe("success");
		controller.endWorkingSpan("finished");
		// Folded with main's reply to a single line: the answer goes, the request main got stays inline.
		const folded = cardText(ctx, "also add new arrivals");
		expect(folded).not.toContain("Passing it on.");
		expect(folded).toContain("Also add the new arrivals.");
		expect(folded.split("\n")).toHaveLength(1);
	});

	it("settles a card placed while its answer streams once its answer and request are final", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => first.promise);
		const gate = Promise.withResolvers<void>();
		let admit: (() => void) | undefined;
		const prompt = vi.fn((_text: string, options?: { onPromptAdmitted?: () => void }) => {
			admit = () => {
				options?.onPromptAdmitted?.();
				gate.resolve();
			};
			return gate.promise.then(() => true);
		});
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		const firstCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		expect(firstCard()).toBeDefined();
		expect(isSettled(firstCard()!.node)).toBe(false);

		turn.mock.calls[0]![0].onTextDelta?.("<inject>First request.</inject>");
		await until(() => prompt.mock.calls.length === 1);
		first.resolve(reply("<inject>First request.</inject> Done."));
		await drain();
		// Answer complete, request still on its way to main: the card stays live.
		expect(isSettled(firstCard()!.node)).toBe(false);
		admit?.();
		await drain();
		// Admission only queued the steer: main can still withdraw it until its transcript records it.
		expect(isSettled(firstCard()!.node)).toBe(false);
		consumeQueued(session);
		await drain();
		expect(isSettled(firstCard()!.node)).toBe(true);
	});

	it("keeps a placed card live after admission until main stops before consuming it", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => first.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx, { composer: fakeComposer() });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		const firstCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		expect(firstCard()).toBeDefined();

		turn.mock.calls[0]![0].onTextDelta?.("<inject>First request.</inject>");
		await until(() => prompt.mock.calls.length === 1);
		first.resolve(reply("<inject>First request.</inject> Done."));
		await drain();
		// Admission only queued the steer; stopping before consumption still rewrites this placed card.
		expect(isSettled(firstCard()!.node)).toBe(false);
		expect(nodeText(firstCard()!.node)).not.toContain("Passed to the agent");

		// A stop that leaves the queue alone (a provider failure) can still deliver it.
		controller.endWorkingSpan("stopped");
		await drain();
		expect(nodeText(firstCard()!.node)).not.toContain("Back in the editor");
		expect(isSettled(firstCard()!.node)).toBe(false);

		await takeQueueBack(session);
		const card = nodeText(firstCard()!.node);
		expect(card).toContain("Back in the editor");
		expect(card).not.toContain("Passed to the agent");
		expect(isSettled(firstCard()!.node)).toBe(true);
	});

	it("keeps following a queued request through a history open, and settles its card when main takes it", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("<inject>First request.</inject> Done.")));
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => prompt.mock.calls.length === 1);
		controller.endWorkingSpan("finished");
		// Opening another view's history closes this one's; the session stays.
		await controller.dispose();
		const card = ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"))!;
		expect(isSettled(card.node)).toBe(false);

		consumeQueued(session);
		await drain();
		expect(isSettled(card.node)).toBe(true);
		expect(nodeText(card.node)).not.toContain("Back in the editor");
	});

	it("keeps a placed handed-back card live on a finished run until its verbatim send is refused", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => first.promise);
		const fallback = Promise.withResolvers<boolean>();
		const prompt = vi.fn((_text: string, _options?: object) => fallback.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx, { composer: fakeComposer() });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		const firstCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		expect(firstCard()).toBeDefined();
		expect(isSettled(firstCard()!.node)).toBe(false);

		controller.endWorkingSpan("finished");
		await until(() => prompt.mock.calls.length === 1);
		await drain();
		expect(isSettled(firstCard()!.node)).toBe(false);

		fallback.reject(new Error("No model selected."));
		await drain();
		await drain();
		const card = nodeText(firstCard()!.node);
		expect(card).toContain("Back in the editor");
		expect(card).not.toContain("Passed to the agent");
		expect(isSettled(firstCard()!.node)).toBe(true);
	});

	it("keeps a placed card live while the final reply's only request is still being delivered", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => first.promise);
		const send = Promise.withResolvers<boolean>();
		let admit: (() => void) | undefined;
		const prompt = vi.fn((_text: string, options?: { onPromptAdmitted?: () => void }) => {
			admit = () => options?.onPromptAdmitted?.();
			return send.promise;
		});
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		const firstCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		expect(firstCard()).toBeDefined();

		// The request closes only in the final reply, not in a streaming delta.
		first.resolve(reply("<inject>First request.</inject> Done."));
		await until(() => prompt.mock.calls.length === 1);
		await drain();
		const card = nodeText(firstCard()!.node);
		expect(card).toContain("Done.");
		expect(card).not.toContain("Passed to the agent");
		expect(isSettled(firstCard()!.node)).toBe(false);

		admit?.();
		await drain();
		expect(isSettled(firstCard()!.node)).toBe(false);
		consumeQueued(session);
		await drain();
		expect(isSettled(firstCard()!.node)).toBe(true);
		send.resolve(true);
	});

	it("keeps a placed fallback card live until its verbatim send is refused", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => first.promise);
		const fallback = Promise.withResolvers<boolean>();
		const prompt = vi.fn((_text: string, _options?: object) => fallback.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx, { composer: fakeComposer() });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		const firstCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		expect(firstCard()).toBeDefined();
		expect(isSettled(firstCard()!.node)).toBe(false);

		// The side turn fails before deciding: its message goes to main verbatim.
		first.reject(new Error("overloaded"));
		await until(() => prompt.mock.calls.length === 1);
		await drain();
		expect(isSettled(firstCard()!.node)).toBe(false);

		fallback.reject(new Error("No model selected."));
		await drain();
		await drain();
		const card = nodeText(firstCard()!.node);
		expect(card).toContain("Back in the editor");
		expect(card).not.toContain("Passed to the agent");
		expect(isSettled(firstCard()!.node)).toBe(true);
	});

	it("keeps a placed no-turn fallback card live until its verbatim send is refused", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => first.promise);
		const fallback = Promise.withResolvers<boolean>();
		const prompt = vi.fn((_text: string, _options?: object) => fallback.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx, { composer: fakeComposer() });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		const spanCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("second question"));
		expect(spanCard()).toBeDefined();
		expect(isSettled(spanCard()!.node)).toBe(false);

		// With no model, the queued message's side turn never starts; it goes to main verbatim.
		Object.assign(session, { model: undefined });
		first.resolve(reply("First done."));
		await until(() => prompt.mock.calls.length === 1);
		await drain();
		expect(isSettled(spanCard()!.node)).toBe(false);

		fallback.reject(new Error("No model selected."));
		await drain();
		await drain();
		const card = nodeText(spanCard()!.node);
		expect(card).toContain("Back in the editor");
		expect(card).not.toContain("Passed to the agent");
		expect(isSettled(spanCard()!.node)).toBe(true);
	});

	it("answers each of a run's messages in its own card, where it was sent", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi
			.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Second answer.")))
			.mockImplementationOnce(() => pending.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));
		const mainSays = (text: string) => ctx.present(() => jsx("md", { text }));
		const parts = ["main before", "first question", "main between", "second question", "main after"];

		mainSays("main before");
		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		expect(order(ctx, parts)).toEqual(["main before", "first question"]);
		await until(() => turn.mock.calls.length === 1);
		mainSays("main between");
		turn.mock.calls[0]![0].onTextDelta?.("Halfway there");
		await drain();
		expect(cardText(ctx, "first question")).toContain("Halfway there");
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		mainSays("main after");
		expect(order(ctx, parts)).toEqual(parts);
		pending.resolve(reply("First answer."));
		await until(() => turn.mock.calls.length === 2);
		await controller.flush();
		await drain();
		// The follow-up's answer lands in its own card, though both are one topic.
		expect(cardText(ctx, "second question")).toContain("Second answer.");
		expect(cardText(ctx, "second question")).not.toContain("First answer.");
		expect(cardText(ctx, "first question")).not.toContain("Second answer.");
		// The newer aside folded the first; opened again, it still shows its own answer, in place.
		expect(cardText(ctx, "first question")).not.toContain("First answer.");
		notesIn(ctx.shell)[0]!.press("btw-expand");
		expect(cardText(ctx, "first question")).toContain("First answer.");
		expect(cardText(ctx, "second question")).toContain("Second answer.");
		expect(order(ctx, parts)).toEqual(parts);
		// Nothing went to main: the rail keeps the accent.
		expect(cardTone(ctx, "first question")).toBeUndefined();

		controller.endWorkingSpan("finished");
		expect(order(ctx, parts)).toEqual(parts);
	});

	type Step = (controller: BtwController, advance: (ms: number) => void) => unknown;
	it.each<[string, Step]>([
		["the fold key is pressed", controller => controller.handleFoldKey()],
		["an ask or approval prompt opens", controller => controller.foldAnsweredAside()],
		["the agent replies", controller => controller.noteMainTurnEnd({ hasToolCalls: false, hasText: true })],
		[
			"it goes stale",
			(controller, advance) => {
				advance(ASIDE_STALE_MS);
				for (let i = 0; i < ASIDE_STALE_TURNS; i++)
					controller.noteMainTurnEnd({ hasToolCalls: true, hasText: false });
			},
		],
		[
			"a newer aside starts",
			controller => controller.askWhileWorking({ question: "newer", draft: { text: "newer" } }),
		],
		["the run ends", controller => controller.endWorkingSpan("finished")],
	])("keeps an aside open where it was sent, and folds it there when %s", async (_when, step) => {
		let now = 1_000;
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("On it.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx, undefined, () => now));
		const settle = async () => {
			await controller.flush();
			await drain();
		};
		const parts = ["main before", "my question", "main after"];

		ctx.present(() => jsx("md", { text: "main before" }));
		expect(await controller.askWhileWorking(said("my question"))).toBe(true);
		await settle();
		ctx.present(() => jsx("md", { text: "main after" }));
		expect(cardText(ctx, "my question")).toContain("On it.");
		expect(order(ctx, parts)).toEqual(parts);

		await step(controller, ms => (now += ms));
		await settle();
		expect(cardText(ctx, "my question")).not.toContain("On it.");
		expect(order(ctx, parts).filter(part => part !== undefined)).toEqual(parts);
	});

	it("restores an aside after its run ended under another agent's transcript, and never places it there", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const branch = [
			{ id: "leaf-1", type: "message", message: { text: "main before", timestamp: 5 } },
			{ id: "leaf-2", type: "message", message: { text: "main after", timestamp: 20 } },
		];
		Object.assign(ctx.sessionManager, { getBranch: () => branch });
		const redraw = () => {
			ctx.shell.transcript.clear();
			for (const { message } of branch)
				ctx.transcriptBlocks.set(
					message as never,
					ctx.present(() => jsx("md", { text: message.text })),
				);
		};
		const parts = ["main before", "my question", "main after"];
		const controller = track(new BtwController(ctx, undefined, () => 10));

		expect(await controller.askWhileWorking(said("my question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		redraw();
		await controller.placeNotes();
		expect(order(ctx, parts)).toEqual(parts);

		// The run ends while a subagent is on screen: main gets the card once it is back.
		ctx.shell.transcript.clear();
		focus(ctx, focusedSession(answering()));
		controller.endWorkingSpan("finished");
		await controller.placeNotes();
		expect(ctx.shell.transcript.blocks()).toHaveLength(0);
		Object.assign(ctx, { focusedAgentId: undefined, viewSession: session });
		redraw();
		await controller.placeNotes();
		expect(order(ctx, parts)).toEqual(parts);
	});

	it("lets a terminal retire a placed card once it is answered, never while it streams", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("how is it going"))).toBe(true);
		const card = ctx.shell.transcript.blocks().at(-1)!;
		expect(isSettled(card.node)).toBe(false);
		pending.resolve(reply("Still on the tests."));
		await controller.flush();
		await drain();
		expect(isSettled(card.node)).toBe(true);
		// Settled, it still folds.
		expect(controller.handleFoldKey()).toBe(true);
		expect(cardText(ctx, "how is it going")).not.toContain("Still on the tests.");
	});

	it("keeps an answered terminal card out of scrollback until its picture loads", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const session = fakeSession(turn as unknown as Turn, {
			prompt: mainPrompt(),
			isStreaming: true,
			sessionManager: { getCwd: () => os.tmpdir() },
		});
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		const served = Promise.withResolvers<void>();
		await using server = Bun.serve({
			port: 0,
			async fetch() {
				await served.promise;
				return new Response(Buffer.from(picture.data, "base64"), { headers: { "content-type": "image/png" } });
			},
		});

		expect(await controller.askWhileWorking(said("show me"))).toBe(true);
		const card = ctx.shell.transcript.blocks().at(-1)!;
		pending.resolve(reply(`Look:\n\n<img src="${server.url}shot.png" alt="shot">`));
		await controller.flush();
		await drain();
		expect(isSettled(card.node)).toBe(false);
		served.resolve();
		await figureWorkSettled();
		expect(isSettled(card.node)).toBe(true);
	});

	it("puts the run's placed cards back where they were sent when a rebuild redraws the transcript mid-run, still streaming", async () => {
		let now = 10;
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const branch = [
			{ id: "leaf-1", type: "message", message: { text: "main before", timestamp: 5 } },
			{ id: "leaf-2", type: "message", message: { text: "main after", timestamp: 20 } },
		];
		Object.assign(ctx.sessionManager, { getBranch: () => branch });
		const draw = (entry: (typeof branch)[number]) =>
			ctx.transcriptBlocks.set(
				entry.message as never,
				ctx.present(() => jsx("md", { text: entry.message.text })),
			);
		const parts = ["main before", "first question", "second question", "main after"];
		const controller = track(new BtwController(ctx, undefined, () => now));

		draw(branch[0]!);
		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		now = 11;
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		draw(branch[1]!);

		ctx.shell.transcript.clear();
		for (const entry of branch) draw(entry);
		await controller.placeNotes();
		expect(order(ctx, parts)).toEqual(parts);
		turn.mock.calls[0]![0].onTextDelta?.("Halfway there");
		await drain();
		// The queued second message folded the first card, which still streams behind its line.
		notesIn(ctx.shell)[0]!.press("btw-expand");
		expect(cardText(ctx, "first question")).toContain("Halfway there");

		// Another agent's transcript never gets them.
		ctx.shell.transcript.clear();
		focus(ctx, focusedSession(answering()));
		await controller.placeNotes();
		expect(ctx.shell.transcript.blocks()).toHaveLength(0);
	});

	it("keeps an aside sent after a /btw follow-up on its topic when a rebuild restores the cards (#24926)", async () => {
		const turn = vi
			.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Next answer.")))
			.mockImplementationOnce(() => Promise.resolve(reply("First answer.")))
			.mockImplementationOnce(() => Promise.resolve(reply("Follow-up answer.")))
			.mockImplementationOnce(() => Promise.resolve(reply("Second answer.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx.sessionManager, { getBranch: () => [{ id: "leaf-1", type: "custom" }] });
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));
		const settle = async (calls: number) => {
			await until(() => turn.mock.calls.length === calls);
			await controller.flush();
			await drain();
		};

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await settle(1);
		notesIn(ctx.shell)[0]!.press("btw-reply");
		expect(await controller.submitFollowUp("follow-up question")).toBe(true);
		await settle(2);
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		await settle(3);

		await controller.placeNotes();
		expect(cardText(ctx, "second question")).toContain("Second answer.");

		// The next run's topic replaces the aside's request; the finished /btw one is still behind the stored topic.
		controller.endWorkingSpan("finished");
		expect(await controller.askWhileWorking(said("next run"))).toBe(true);
		await settle(4);
		await controller.placeNotes();
		expect(transcriptCards(ctx, "second question")).toHaveLength(1);
	});

	it("folds the newest open side card with each Tab, then leaves Tab to the composer", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Checked it.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session, { steeringTarget: "aside" });
		setNative(ctx.shell, true);
		Object.assign(ctx, { composer: new Composer() });
		const controller = track(new BtwController(ctx));

		// One aside card + one /btw card in Tern: Tab folds newest first, then the earlier one, then leaves Tab to composer.
		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await controller.flush();
		await drain();
		expect(await controller.start("second question")).toBe(true);
		await controller.flush();
		await drain();
		expect(cardText(ctx, "first question")).toContain("Checked it.");
		expect(cardText(ctx, "second question")).toContain("Checked it.");
		expect(controller.handleTabKey()).toBe(true);
		expect(cardText(ctx, "second question")).not.toContain("Checked it.");
		expect(cardText(ctx, "first question")).toContain("Checked it.");
		expect(controller.handleTabKey()).toBe(true);
		expect(cardText(ctx, "first question")).not.toContain("Checked it.");
		expect(controller.handleTabKey()).toBe(false);
	});

	it("folds the open aside with Tab only while the composer has no use for it and asides are on", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Still on the tests.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session, { steeringTarget: "aside" });
		const composer = new Composer();
		Object.assign(ctx, { composer });
		const controller = track(new BtwController(ctx));
		expect(controller.handleTabKey()).toBe(false);
		expect(await controller.askWhileWorking(said("how is it going"))).toBe(true);
		await controller.flush();
		await drain();
		const tabHint = `${actionKey("tui.input.tab", ctx.keybindings)} fold`;
		const foldHint = `${actionKey("app.btw.fold", ctx.keybindings)} fold`;
		expect(cardText(ctx, "how is it going")).toContain(tabHint);

		// A draft or a shown prediction keeps Tab, and the hint names the other key.
		composer.setText("src/");
		expect(controller.handleTabKey()).toBe(false);
		expect(cardText(ctx, "how is it going")).toContain(foldHint);
		composer.setText("");
		composer.setPredictions({ choices: () => ["run the tests"], shown: () => {}, accepted: () => {} });
		expect(controller.handleTabKey()).toBe(false);
		expect(cardText(ctx, "how is it going")).toContain(foldHint);
		composer.setPredictions(undefined);
		cfgSteeringTarget.override(ctx.settings, "steer");
		expect(controller.handleTabKey()).toBe(false);
		cfgSteeringTarget.override(ctx.settings, "aside");
		expect(cardText(ctx, "how is it going")).toContain("Still on the tests.");

		// It folds in place, and the next Tab is the composer's again.
		expect(controller.handleTabKey()).toBe(true);
		const folded = cardText(ctx, "how is it going");
		expect(folded).not.toContain("Still on the tests.");
		expect(folded.split("\n")).toHaveLength(1);
		expect(controller.handleTabKey()).toBe(false);
	});

	it("folds an answered aside to one line when main finishes, while an explicitly reopened card stays open", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Still on the tests.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));
		const ask = async (text: string) => {
			expect(await controller.askWhileWorking(said(text))).toBe(true);
			await controller.flush();
			await drain();
		};

		// First run: folding and reopening marks the card user-expanded, so neither a newer aside nor the end folds it.
		await ask(`first question\n\n${"and more ".repeat(40)}`);
		expect(cardText(ctx, "first question")).toContain("Still on the tests.");
		expect(controller.handleFoldKey()).toBe(true);
		expect(transcriptCards(ctx, "first question")[0]).not.toContain("Still on the tests.");
		expect(controller.handleFoldKey()).toBe(true);
		expect(transcriptCards(ctx, "first question")[0]).toContain("Still on the tests.");
		await ask("second question");
		expect(transcriptCards(ctx, "first question")[0]).toContain("Still on the tests.");
		controller.endWorkingSpan("finished");
		expect(transcriptCards(ctx, "first question")[0]).toContain("Still on the tests.");

		// Second run: auto-folds to one line when main finishes, still reachable via fold key.
		await ask("third question");
		controller.endWorkingSpan("finished");
		const third = transcriptCards(ctx, "third question")[0]!;
		expect(third).not.toContain("Still on the tests.");
		expect(third.split("\n")).toHaveLength(1);
		expect(controller.handleFoldKey()).toBe(true);
		expect(transcriptCards(ctx, "third question")[0]).toContain("Still on the tests.");

		// A question longer than the line folds to a single line leaving room for the key that opens it.
		await ask(`fourth question ${"and more ".repeat(40)}`);
		expect(controller.handleFoldKey()).toBe(true);
		const fourth = transcriptCards(ctx, "fourth question")[0]!;
		expect(fourth.split("\n")).toHaveLength(1);
		expect(fourth).toContain("expand");
	});

	it("folds the latest answered aside on handoff or dual-signal long-run staleness, and auto-folds unfocused /btw notes when main answers", async () => {
		let now = 1_000;
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Checked it.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx, undefined, () => now));
		const settle = async () => {
			await controller.flush();
			await drain();
		};

		// Dual-signal staleness: turns alone or time alone never fold the aside; both together do.
		ctx.present(() => jsx("md", { text: "step 1" }));
		expect(await controller.askWhileWorking(said("quick check"))).toBe(true);
		await settle();
		for (let i = 0; i < ASIDE_STALE_TURNS; i++) {
			controller.noteMainTurnEnd({ hasToolCalls: true, hasText: false });
		}
		expect(cardText(ctx, "quick check")).toContain("Checked it.");
		now += ASIDE_STALE_MS;
		controller.noteMainTurnEnd({ hasToolCalls: true, hasText: false });
		const [staleCard] = transcriptCards(ctx, "quick check");
		expect(staleCard).not.toContain("Checked it.");
		expect(staleCard!.split("\n")).toHaveLength(1);

		// Time alone without enough turns keeps the aside open (new run opens a fresh card).
		controller.endWorkingSpan("finished");
		expect(await controller.askWhileWorking(said("second check"))).toBe(true);
		await settle();
		now += ASIDE_STALE_MS * 2;
		for (let i = 0; i < ASIDE_STALE_TURNS - 1; i++) {
			controller.noteMainTurnEnd({ hasToolCalls: true, hasText: false });
		}
		expect(cardText(ctx, "second check")).toContain("Checked it.");

		// An interactive prompt (`foldAnsweredAside`, e.g. ask/approval) folds an answered aside right away.
		controller.foldAnsweredAside();
		expect(transcriptCards(ctx, "second check")[0]).not.toContain("Checked it.");

		// A final main answer folds an answered aside and unfocused settled /btw notes, leaving focused notes open.
		controller.endWorkingSpan("finished");
		expect(await controller.start("unfocused note")).toBe(true);
		await settle();
		expect(await controller.start("focused note")).toBe(true);
		await settle();
		const cards = notesIn(ctx.shell);
		const unfocused = cards.find(card => card.text().includes("unfocused note"))!;
		const focused = cards.find(card => card.text().includes("focused note") && !card.text().includes("unfocused"))!;
		focused.press("btw-focus");
		expect(await controller.askWhileWorking(said("before reply"))).toBe(true);
		await settle();
		controller.noteMainTurnEnd({ hasToolCalls: false, hasText: true });
		expect(transcriptCards(ctx, "before reply")[0]).not.toContain("Checked it.");
		expect(unfocused.folded).toBe(true);
		expect(focused.folded).toBe(false);
	});

	it("orders side cards across runs and targets the newest entry with the fold key", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("On it.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));
		const settle = async () => {
			await controller.flush();
			await drain();
		};

		ctx.present(() => jsx("md", { text: "main working" }));
		expect(await controller.askWhileWorking(said("first aside"))).toBe(true);
		await settle();
		expect(await controller.askWhileWorking(said("second aside"))).toBe(true);
		await settle();
		controller.endWorkingSpan("finished");
		expect(await controller.start("side question")).toBe(true);
		await settle();
		const sideNote = () => notesIn(ctx.shell).find(card => card.text().includes("side question"))!;
		// The fold key acts on the newest entry: the /btw note now, the next run's aside next.
		sideNote().press("btw-focus");
		expect(controller.isFocused()).toBe(true);
		expect(controller.handleFoldKey()).toBe(true);
		expect(sideNote().folded).toBe(true);
		expect(controller.isFocused()).toBe(false);
		expect(controller.handleFoldKey()).toBe(true);
		expect(sideNote().folded).toBe(false);
		expect(await controller.askWhileWorking(said("third aside"))).toBe(true);
		await settle();
		expect(controller.handleFoldKey()).toBe(true);
		expect(transcriptCards(ctx, "third aside")[0]).not.toContain("On it.");
		expect(sideNote().folded).toBe(false);
		controller.endWorkingSpan("finished");

		const parts = ["main working", "first aside", "second aside", "side question", "third aside"];
		expect(order(ctx, parts)).toEqual(parts);
	});

	it("folds an aside still answering when the next one queues, and keeps an unanswered one open through a prompt", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));
		expect(controller.handleFoldKey()).toBe(false);

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		turn.mock.calls[0]![0].onTextDelta?.("Halfway there");
		await drain();
		controller.foldAnsweredAside();
		expect(cardText(ctx, "first question")).toContain("Halfway there");
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		expect(cardText(ctx, "first question")).not.toContain("Halfway there");
		expect(notesIn(ctx.shell).map(note => note.folded)).toEqual([true, false]);
	});

	it("leaves the composer alone when an earlier aside is read again, and follows up in the newest", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("On it.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		ctx.setTestLeafId(null);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));
		for (const text of ["first question", "second question"]) {
			expect(await controller.askWhileWorking(said(text))).toBe(true);
			await controller.flush();
			await drain();
		}
		const [first, second] = notesIn(ctx.shell);
		// Reading the first again must not turn the next draft into a follow-up.
		first!.press("btw-expand");
		expect(first!.folded).toBe(false);
		expect(controller.isFocused()).toBe(false);
		second!.press("btw-fold");

		first!.press("btw-reply");
		expect(controller.isFocused()).toBe(true);
		expect(second!.folded).toBe(false);
		expect(await controller.submitFollowUp("manual question")).toBe(true);
		await controller.flush();
		await drain();
		expect(second!.text()).toContain("manual question");
		expect(first!.text()).not.toContain("manual question");
		second!.press("btw-fold");
		expect(controller.isFocused()).toBe(false);

		expect(await controller.askWhileWorking(said("next question"))).toBe(true);
		await until(() => turn.mock.calls.length === 4);
		const history = turn.mock.calls[3]![0].history!;
		expect(history.map(message => message.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
			"user",
			"assistant",
		]);
		expect(JSON.stringify(history[4]!.content)).toContain("manual question");
		await controller.flush();
		await drain();
		ctx.shell.transcript.clear();
		await controller.placeNotes();
		expect(notesIn(ctx.shell).at(-1)!.text()).toContain("next question");
	});

	it("offers no follow-up or copy on the card of a message that never got a side turn", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => first.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		const second = notesIn(ctx.shell)[1]!;
		second.press("btw-focus");
		controller.endWorkingSpan("finished");
		await controller.flush();
		await drain();
		expect(controller.isFocused()).toBe(false);
		second.press("btw-expand");
		expect(controller.isFocused()).toBe(false);
		expect(second.menu).not.toContain("btw-reply");
		expect(second.menu).not.toContain("btw-copy");
		expect(second.clicks("btw-reply")).toEqual([]);
	});

	it("retries an earlier aside's failed steer from its own card", async () => {
		const turn = vi
			.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Fine.")))
			.mockImplementationOnce(() => Promise.resolve(reply("<inject>Use blue.</inject> Will do.")));
		const prompt = mainPrompt().mockImplementationOnce(async () => {
			throw new Error("No model selected.");
		});
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));
		const settle = async () => {
			await controller.flush();
			await drain();
		};

		expect(await controller.askWhileWorking(said("make it blue"))).toBe(true);
		await settle();
		expect(await controller.askWhileWorking(said("how is it going"))).toBe(true);
		await settle();
		const [first, second] = notesIn(ctx.shell);
		first!.press("btw-inject");
		await until(() => prompt.mock.calls.length === 2);
		consumeQueued(session);
		await settle();
		expect(prompt.mock.calls[1]![0]).toBe("Use blue.");
		// Folded, a card names the request only once main has it.
		expect(first!.text()).toContain("→ Use blue.");
		expect(second!.text()).not.toContain("Use blue.");
	});

	it("passes verbatim <inject/> steers to main as typed without echoing a redundant arrow line", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("don't touch foo.ts"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		turn.mock.calls[0]![0].onTextDelta?.("<inject/>");
		await until(() => prompt.mock.calls.length === 1);
		expect(prompt.mock.calls[0]![0]).toBe("don't touch foo.ts");
		consumeQueued(session);
		pending.resolve(reply("<inject/>Got it, leaving foo.ts alone."));
		await controller.flush();
		await drain();

		const card = cardText(ctx, "don't touch foo.ts");
		expect(card).toContain("Passed to the agent");
		expect(card).toContain("Got it, leaving foo.ts alone.");
		expect(card).not.toContain("→ don't touch foo.ts");
		expect(cardTone(ctx, "don't touch foo.ts")).toBe("success");
	});

	it("gives mid-turn aside cards full affordances (manual steer escape hatch and follow-up) and runs independently of /btw", async () => {
		const btwPending = Promise.withResolvers<TurnResult>();
		const asidePending = Promise.withResolvers<TurnResult>();
		const turn = vi
			.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Follow-up answer.")))
			.mockImplementationOnce(() => btwPending.promise)
			.mockImplementationOnce(() => asidePending.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));

		// A running /btw does not block a mid-turn aside.
		expect(await controller.start("Side question?")).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		expect(await controller.askWhileWorking(said("is foo updated?"))).toBe(true);
		await until(() => turn.mock.calls.length === 2);

		asidePending.resolve(reply("Not yet."));
		btwPending.resolve(reply("Side answer."));
		await controller.flush();
		await drain();

		// The aside card has full menu/tools: manual "Steer with this" escape hatch when model did not emit <inject>.
		const asideNote = notesIn(ctx.shell).find(card => card.text().includes("is foo updated?"))!;
		expect(asideNote.menu).toContain("btw-steer");
		expect(asideNote.menu).toContain("btw-reply");
		asideNote.press("btw-steer");
		await drain();
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(prompt.mock.calls[0]![0]).toContain("Q: is foo updated?\n\nA: Not yet.");
	});

	it("stages an optimistic aside immediately and drops it with zero model turn on cancel, or commits cleanly", async () => {
		const turn = vi.fn(async (_args: SpanTurnArgs) => reply("Checked."));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		const cancelled = controller.stageAside(said("first thought"))!;
		expect(cancelled).toBeDefined();
		expect(cardText(ctx, "first thought")).toContain("Enter again to steer");
		expect(turn).not.toHaveBeenCalled();

		cancelled.cancel();
		expect(notesIn(ctx.shell)).toHaveLength(0);
		expect(turn).not.toHaveBeenCalled();

		const committed = controller.stageAside(said("second thought"))!;
		expect(cardText(ctx, "second thought")).toContain("Enter again to steer");
		expect(await committed.commit()).toBe(true);
		await controller.flush();
		await drain();
		expect(turn).toHaveBeenCalledTimes(1);
		expect(cardText(ctx, "second thought")).toContain("Checked.");
		expect(cardText(ctx, "second thought")).not.toContain("Enter again to steer");
	});

	it("replays full lookup tool rounds on /btw follow-ups just like aside spans", async () => {
		const lookup: AssistantMessage = {
			...assistantMessage(""),
			content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "config.ts" } }],
			stopReason: "toolUse",
		};
		const result: Message = {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text", text: "port = 8080" }],
			isError: false,
			timestamp: 1,
		};
		const answer = assistantMessage("It uses port 8080.");
		const turn = answering("Still 8080.").mockImplementationOnce(async options => {
			const checkpoint = {
				model: { provider: "anthropic", id: "claude-sonnet-4-5" },
				sideSessionId: options.conversationKey,
				baseMessages: [],
				turns: [],
			};
			await options.onCheckpoint!(checkpoint, "frozen");
			const completed = {
				input: options.question,
				replyText: "It uses port 8080.",
				assistantMessage: answer,
				intermediateMessages: [lookup, result],
				timestamp: answer.timestamp,
			};
			await options.onCheckpoint!({ ...checkpoint, turns: [completed] }, "terminal");
			return { ...completed, messages: [lookup, result, answer] };
		});
		const ctx = makeCtx(fakeSession(turn));
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));

		expect(await controller.start("What port does it use?")).toBe(true);
		await until(() => noteIn(ctx.shell).text().includes("It uses port 8080."));
		await controller.flush();
		const card = noteIn(ctx.shell);
		card.press("btw-focus");
		expect(await controller.submitFollowUp("And what host?")).toBe(true);
		await controller.flush();
		await drain();

		const history = turn.mock.calls[1]![0].checkpoint!.turns;
		expect(history).toHaveLength(1);
		expect(history[0]).toMatchObject({
			input: "What port does it use?",
			intermediateMessages: [lookup, result],
			assistantMessage: answer,
		});
	});

	it("marks a request main never took in back in the editor when main is stopped", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("also update the changelog"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		turn.mock.calls[0]![0].onTextDelta?.("<inject>Also update the changelog.</inject>");
		await until(() => prompt.mock.calls.length === 1);
		await drain();
		// Admission only queued the steer; the card is not marked passed while it can still be withdrawn.
		expect(cardTone(ctx, "also update the changelog")).not.toBe("success");
		expect(cardText(ctx, "also update the changelog")).toContain("Passing to the agent");
		pending.resolve(reply("<inject>Also update the changelog.</inject> Will do."));
		await controller.flush();
		await drain();
		expect(cardTone(ctx, "also update the changelog")).not.toBe("success");

		// Esc withdrew it from main's queue before the next step: it never reached main's transcript.
		await takeQueueBack(session);
		controller.endWorkingSpan("stopped");
		const card = transcriptCards(ctx, "also update the changelog")[0]!;
		expect(card).toContain("Back in the editor");
		expect(card).not.toContain("Passed to the agent");
	});

	it("passes the question's images to main with the request", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const controller = track(new BtwController(makeCtx(session)));
		const image: ImageContent = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };

		expect(
			await controller.askWhileWorking({
				question: "make the header look like this",
				images: [image],
				draft: { text: "make the header look like this" },
			}),
		).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		turn.mock.calls[0]![0].onTextDelta?.("<inject>Make the header look like the attached image.</inject>");
		await until(() => prompt.mock.calls.length === 1);
		expect(prompt.mock.calls[0]![0] as unknown).toEqual([
			{ type: "text", text: "Make the header look like the attached image." },
			image,
		]);
		pending.resolve(reply("Done."));
	});

	it("gives a run's messages back and drops its card when main moves to another session mid-run", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const composer = fakeComposer();
		Object.assign(ctx, { composer });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("rename the module"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		(ctx as unknown as { setTestSessionId(id: string): void }).setTestSessionId("session-2");
		await controller.dispose();

		expect(composer.text()).toBe("rename the module");
		expect(prompt).not.toHaveBeenCalled();
		expect(transcriptCards(ctx, "rename the module")).toHaveLength(0);
	});

	it("when main is stopped, puts an undecided turn's message and the queue back in the editor instead of sending them", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const composer = fakeComposer();
		Object.assign(ctx, { composer });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("also add new arrivals"))).toBe(true);
		expect(await controller.askWhileWorking(said("and make it blue"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);

		controller.endWorkingSpan("stopped");
		expect(turn.mock.calls[0]![0].signal?.aborted).toBe(true);
		await controller.flush();
		await drain();
		expect(prompt).not.toHaveBeenCalled();
		expect(composer.text()).toBe("also add new arrivals\n\nand make it blue");
	});

	it("when main finishes while the first turn is still starting, sends each message exactly once, in order", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const controller = track(new BtwController(makeCtx(session)));

		const first = controller.askWhileWorking(said("m1"));
		const second = controller.askWhileWorking(said("m2"));
		controller.endWorkingSpan("finished");
		// Both were taken: the input path must not steer either one again.
		expect(await first).toBe(true);
		expect(await second).toBe(true);
		await until(() => prompt.mock.calls.length === 2);
		await controller.flush();
		await drain();
		expect(prompt.mock.calls.map(([text]) => text)).toEqual(["m1", "m2"]);
	});

	it("drops a span left by a run that ended without agent_end: the next run's message opens a new topic", async () => {
		const turn = vi.fn(async (_args: SpanTurnArgs) => reply("Fine."));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx, { composer: fakeComposer() });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("how's it going?"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		await controller.flush();
		await drain();
		controller.beginWorkingRun();
		expect(await controller.askWhileWorking(said("and now?"))).toBe(true);
		await until(() => turn.mock.calls.length === 2);
		expect(turn.mock.calls[1]![0].history).toEqual([]);
	});

	it("puts a message main refused back in the editor", async () => {
		const turn = vi.fn(async (_args: SpanTurnArgs) => {
			throw new Error("overloaded");
		});
		const prompt = vi.fn<MainPrompt>(async () => {
			throw new Error("No model selected.");
		});
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const composer = fakeComposer();
		Object.assign(ctx, { composer });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("use blue"))).toBe(true);
		await until(() => composer.text() === "use blue");
		expect(prompt).toHaveBeenCalledTimes(1);
	});

	it("steers the message as is when its side turn fails before deciding, and opens a new topic after the run", async () => {
		const turn = vi
			.fn(async (_args: SpanTurnArgs) => reply("Fine."))
			.mockImplementationOnce(async () => {
				throw new Error("overloaded");
			});
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const controller = track(new BtwController(makeCtx(session)));

		expect(await controller.askWhileWorking(said("use blue for the banner"))).toBe(true);
		await until(() => prompt.mock.calls.length === 1);
		expect(prompt.mock.calls[0]![0]).toBe("use blue for the banner");

		controller.endWorkingSpan("finished");
		expect(await controller.askWhileWorking(said("how's it going?"))).toBe(true);
		await until(() => turn.mock.calls.length === 2);
		expect(turn.mock.calls[1]![0].history).toEqual([]);
	});
});

describe("BtwController magic keywords", () => {
	const harness = useSessionHarness();

	it("applies a keyword from the question when the side answer's block drops it", async () => {
		const typed = "chillax, and also handle the empty input case";
		const { session, mock } = harness.create({
			mock: { responses: [{ content: ["working"] }, { content: ["done"] }] },
			model: getBundledModel("anthropic", "claude-sonnet-5-5"),
			agent: { convertToLlm },
		});
		session.setThinkingLevel(Effort.High);
		const block = "<inject>Also handle the empty input case.</inject>";
		vi.spyOn(session, "runEphemeralTurn").mockImplementation(async args => {
			args.onTextDelta?.(block);
			return reply(block);
		});
		const controller = track(new BtwController(makeCtx(session)));
		let asked = false;
		session.agent.setOnBeforeYield(async () => {
			if (asked) return;
			asked = true;
			const queued = Promise.withResolvers<void>();
			const stop = session.subscribe(event => {
				if (event.type === "queue_update") queued.resolve();
			});
			expect(await controller.askWhileWorking({ question: typed, draft: { text: typed } })).toBe(true);
			await queued.promise;
			stop();
		});

		await session.prompt("refactor the parser");

		const custom = session.messages.flatMap(message => (message.role === "custom" ? [message.customType] : []));
		expect(custom).toEqual(["chillax-notice", BTW_INJECT_MESSAGE_TYPE]);
		expect(mock.calls.map(call => call.options?.reasoning)).toEqual([Effort.High, Effort.Low]);
	});
});

describe("BtwController inject", () => {
	const steeringReply =
		"It keeps retrying the flaky build.\n<inject>\n/stop retrying; run the unit tests first\n</inject>";
	const steeringPrompt = "/stop retrying; run the unit tests first";
	/** The default `app.btw.inject` key. */
	const altI = "alt+i";
	const question = "Write a steering prompt to stop it";
	type InjectPrompt = (
		text: string,
		options?: { expandPromptTemplates?: boolean; onPromptAdmitted?: () => void },
	) => Promise<boolean>;

	const admitted: InjectPrompt = async (_text, options) => {
		options?.onPromptAdmitted?.();
		return true;
	};
	const steeringTurn = () => answering(steeringReply);
	const injectSession = (turn: Turn, prompt = vi.fn(admitted), extra: object = {}) =>
		fakeSession(turn, { prompt, ...extra }) as unknown as Session & { prompt: Mock<InjectPrompt> };
	const shown = (ctx: InteractiveModeContext) => inlineText(ctx.shell, 100);

	/** Asks for a steering answer; omits the setting by default so the default-on behavior is exercised. */
	async function steer(
		options: { prompt?: Mock<InjectPrompt>; inject?: boolean; native?: boolean; extra?: object } = {},
	) {
		const session = injectSession(steeringTurn(), options.prompt, options.extra);
		const settings = options.inject === false ? { "btw.inject": false } : {};
		const fixture = await ask({ session, settings, native: options.native, question });
		return { ...fixture, turn: session.runBtwTurn as unknown as Turn, session };
	}

	it("by default, offers actionable steers and sends the block verbatim and unexpanded, exactly once", async () => {
		const { ctx, controller, turn, session } = await steer();
		expect(turn.mock.calls[0]?.[0].inject).toBe(true);
		expect(shown(ctx)).toContain(BTW_INJECT_LABEL);
		expect(shown(ctx)).not.toContain("<inject>");

		expect(controller.handleInject()).toBe(true);
		// A leading slash stays text: no slash-command or template expansion.
		expect(session.prompt).toHaveBeenCalledWith(
			steeringPrompt,
			// No side-answer block shows it: main's transcript does, as `btw → main`.
			expect.objectContaining({ customType: BTW_INJECT_MESSAGE_TYPE, display: true }),
		);
		expect(shown(ctx)).toContain(BTW_INJECTED_LABEL);
		expect(controller.canInject()).toBe(false);
		expect(controller.handleInject()).toBe(false);
		expect(session.prompt).toHaveBeenCalledTimes(1);
	});

	it("ignores the key while a send is in flight and rolls a failed or dropped send back so it can retry", async () => {
		const dropped = Promise.withResolvers<boolean>();
		const refusedSend = Promise.withResolvers<boolean>();
		const prompt = vi
			.fn<InjectPrompt>()
			// Still being admitted when it is dropped.
			.mockImplementationOnce(() => dropped.promise)
			// Admitted, then refused before any turn runs (no model selected).
			.mockImplementationOnce((_text, options) => {
				options?.onPromptAdmitted?.();
				return refusedSend.promise;
			})
			// Dropped by an abort race that resolves without ever admitting the prompt.
			.mockImplementationOnce(async () => true);
		const { ctx, controller } = await steer({ prompt });

		expect(controller.handleInject()).toBe(true);
		expect(controller.handleInject()).toBe(false);
		dropped.reject(new Error("The prompt was dropped"));
		await drain();
		expect(controller.canInject()).toBe(true);

		expect(controller.handleInject()).toBe(true);
		expect(shown(ctx)).toContain(BTW_INJECTED_LABEL);
		refusedSend.reject(new Error("No model selected."));
		await drain();
		expect(shown(ctx)).not.toContain(BTW_INJECTED_LABEL);
		expect(controller.canInject()).toBe(true);
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("No model selected."));
		expect(controller.handleInject()).toBe(true);
		await drain();
		expect(shown(ctx)).not.toContain(BTW_INJECTED_LABEL);
		expect(controller.canInject()).toBe(true);
		expect(ctx.showStatus).toHaveBeenLastCalledWith(expect.stringContaining("not sent"), expect.anything());
		expect(prompt).toHaveBeenCalledTimes(3);
	});

	it("refuses to inject while a branch of the same answer is in flight", async () => {
		const branch = Promise.withResolvers<void>();
		const { ctx, controller, session } = await steer();
		ctx.handleBtwBranch = vi.fn(() => branch.promise);
		const branching = controller.handleBranch();
		expect(controller.canInject()).toBe(false);
		expect(controller.handleInject()).toBe(false);
		branch.resolve();
		await branching;
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("with btw.inject off or as a collab guest (/btw refused: turns run on the host), neither asks for a block nor sends one", async () => {
		const off = await steer({ inject: false });
		const checkpointed = steeringTurn();
		const runEphemeralTurn = vi.fn(async (_args: { promptText: string }) => reply(steeringReply));
		const guest = injectSession(checkpointed, undefined, { runEphemeralTurn });
		const guestCtx = Object.assign(makeCtx(guest, { "btw.inject": true }), { collabGuest: {} });
		const guestController = track(new BtwController(guestCtx));
		await guestController.start(question);
		await drain();

		expect(off.turn.mock.calls[0]?.[0].inject).toBe(false);
		expect(runEphemeralTurn).not.toHaveBeenCalled();
		expect(checkpointed).not.toHaveBeenCalled();
		for (const { ctx, controller, session } of [
			off,
			{ ctx: guestCtx, controller: guestController, session: guest },
		]) {
			expect(shown(ctx)).not.toContain(BTW_INJECT_LABEL);
			expect(controller.handleInject()).toBe(false);
			expect(session.prompt).not.toHaveBeenCalled();
		}
	});

	it("never injects a focused subagent's side answer into main", async () => {
		const focusedTurn = steeringTurn();
		const main = injectSession(steeringTurn());
		const ctx = focus(makeCtx(main, { "btw.inject": true }), focusedSession(focusedTurn));
		const controller = track(new BtwController(ctx));
		await controller.start("What is the worker doing?");
		await drain();

		expect(focusedTurn.mock.calls[0]?.[0].inject).toBe(false);
		expect(controller.handleInject()).toBe(false);
		expect(main.prompt).not.toHaveBeenCalled();
	});

	it("in Tern sends from the history sheet with the inject key, once per answer", async () => {
		const { ctx, controller, session } = await steer({ native: true });
		await controller.start("");
		const sheet = historySheet(ctx.shell);
		// A bare letter never sends: only the bound chord does.
		sheet.press("i");
		expect(session.prompt).not.toHaveBeenCalled();
		sheet.press(altI);
		sheet.press(altI);
		expect(session.prompt).toHaveBeenCalledTimes(1);
		expect(session.prompt).toHaveBeenCalledWith(steeringPrompt, expect.anything());
		expect(sheet.text()).toContain(BTW_INJECTED_LABEL);
		// The transcript note shows the block sent and offers it no more.
		const note = noteIn(ctx.shell);
		expect(note.text()).toContain(BTW_INJECTED_LABEL);
		expect(note.menu).not.toContain("btw-inject");
	});

	it("in Tern offers a clickable steer action on the note card and sends with Alt+I or menu, once per answer", async () => {
		const { ctx, session } = await steer({ native: true });
		const note = noteIn(ctx.shell);
		expect(note.text()).toContain(BTW_INJECT_LABEL);
		expect(note.menu).toContain("btw-inject");
		expect(note.clicks("btw-inject")).toContain("omp.btw.inject.action");
		note.press("btw-inject");
		note.press("btw-inject");
		expect(session.prompt).toHaveBeenCalledTimes(1);
		expect(session.prompt).toHaveBeenCalledWith(steeringPrompt, expect.anything());
		expect(note.clicks("btw-inject")).toEqual([]);
		// Folding a note whose steer was sent keeps the sent steer inline on a single green-rail line.
		note.press("btw-fold");
		expect(note.folded).toBe(true);
		expect(note.text()).toContain(steeringPrompt);
		expect(note.text().split("\n")).toHaveLength(1);

		// Alt+I also sends directly for an active Tern note without opening history.
		const second = await steer({ native: true });
		expect(second.controller.canInject()).toBe(true);
		expect(second.controller.handleInject()).toBe(true);
		expect(second.session.prompt).toHaveBeenCalledTimes(1);
		expect(second.session.prompt).toHaveBeenCalledWith(steeringPrompt, expect.anything());
	});

	it("offers no inject for answers saved by an earlier run; their blocks read as plain text", async () => {
		await withManager(async manager => {
			const session = injectSession(steeringTurn());
			const ctx = makeCtx(session, { "btw.inject": true });
			ctx.sessionManager = manager;
			const earlier = track(new BtwController(ctx));
			manager.appendMessage({ role: "user", content: "Main task", timestamp: Date.now() });
			await manager.ensureOnDisk();
			await earlier.start(question);
			await drain();
			earlier.handleEscape();
			await earlier.flush();
			await earlier.dispose();

			const restarted = track(new BtwController(ctx));
			await restarted.start("");
			const sheet = historySheet(ctx.shell);
			expect(sheet.text(120)).toContain("run the unit tests first");
			expect(sheet.text(120)).not.toContain(BTW_INJECT_LABEL);
			sheet.press(altI);
			expect(session.prompt).not.toHaveBeenCalled();
		});
	});

	it("never offers an answer asked while btw.inject was off, even after turning it on", async () => {
		const { ctx, controller, session } = await steer({ inject: false });
		cfgBtwInject.override(ctx.settings, true);
		await controller.start("");
		const sheet = historySheet(ctx.shell);
		expect(sheet.text(120)).not.toContain(BTW_INJECT_LABEL);
		sheet.press(altI);
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("waits for startup-deferred extensions before sending, and drops the send if the session switched", async () => {
		let load = Promise.withResolvers<void>();
		const session = injectSession(steeringTurn(), undefined, {
			hasPendingDeferredExtensions: true,
			loadDeferredExtensions: vi.fn(() => load.promise),
		});
		const ctx = makeCtx(session, { "btw.inject": true });
		const injecting = async () => {
			load = Promise.withResolvers<void>();
			const controller = track(new BtwController(ctx));
			await controller.start(question);
			await drain();
			expect(controller.handleInject()).toBe(true);
			return controller;
		};

		const first = await injecting();
		expect(session.prompt).not.toHaveBeenCalled();
		// A branch now would race the pending send.
		expect(first.canBranch()).toBe(false);
		load.resolve();
		await drain();
		expect(session.prompt).toHaveBeenCalledTimes(1);
		expect(first.canBranch()).toBe(true);

		// `/new` or a session switch disposes the controller while the extensions still load.
		const second = await injecting();
		await second.dispose();
		// The cancelled send no longer blocks branching in the session loaded next.
		await second.start(question);
		await drain();
		expect(second.canBranch()).toBe(true);
		load.resolve();
		await drain();
		expect(session.prompt).toHaveBeenCalledTimes(1);
		await second.dispose();

		// `/move` or `/wt` starts while the extensions still load; they finish mid-relocation.
		const third = await injecting();
		const moved = await third.withSessionMove(async () => {
			load.resolve();
			await drain();
			return false;
		});
		expect(moved).toBe(false);
		expect(session.prompt).toHaveBeenCalledTimes(1);
		expect(third.canInject()).toBe(true);
	});

	it("takes back a send the session drops, so the key is the one way to retry", async () => {
		let reclaimed: boolean | undefined;
		const prompt = vi.fn<InjectPrompt>(async text => {
			// The session hands a dropped prompt to its drop handler, then rejects (`throwOnDrop`).
			reclaimed = controller.reclaimDroppedPrompt({ text, reason: "Session cost cap reached" });
			throw new Error("Prompt dropped before provider dispatch.");
		});
		const { ctx, controller } = await steer({ prompt });

		expect(controller.handleInject()).toBe(true);
		await drain();
		expect(reclaimed).toBe(true);
		expect(ctx.showError).toHaveBeenCalledTimes(1);
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Session cost cap reached"));
		expect(shown(ctx)).not.toContain(BTW_INJECTED_LABEL);
		expect(controller.canInject()).toBe(true);
		// Any other dropped prompt still goes back to the editor.
		expect(controller.reclaimDroppedPrompt({ text: "a typed prompt" })).toBe(false);
	});

	it("keeps the mark when the send fails after reaching the transcript, so it is never sent twice", async () => {
		const messages: { role: string }[] = [];
		const prompt = vi.fn<InjectPrompt>(async (_text, options) => {
			options?.onPromptAdmitted?.();
			messages.push({ role: "user" });
			throw new Error("Provider crashed mid-turn");
		});
		const { ctx, controller } = await steer({ prompt, extra: { messages } });

		expect(controller.handleInject()).toBe(true);
		await drain();
		expect(shown(ctx)).toContain(BTW_INJECTED_LABEL);
		expect(controller.canInject()).toBe(false);
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Provider crashed mid-turn"));
		expect(ctx.showError).not.toHaveBeenCalledWith(expect.stringContaining("Cannot inject"));
		expect(prompt).toHaveBeenCalledTimes(1);
	});
});

it("renders the ANSI BTW status in its composer and pins the topic rail with Alt+T", async () => {
	using temp = TempDir.createSync("@pi-btw-chrome-");
	const cwd = temp.path();
	const auth = createInMemoryAuthStorage();
	const registry = new ModelRegistry(auth, path.join(cwd, "models.yml"));
	auth.keys.setRuntime("anthropic", "test-key");
	const sessionManager = SessionManager.inMemory(cwd);
	sessionManager.appendMessage({ role: "user", content: "Main anchor", timestamp: 1 });
	const main = new AgentSession({
		agent: new Agent({ initialState: { model: registry.find("anthropic", "claude-sonnet-4-5")! } }),
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: registry,
	});
	const term = createModeTerminal({ columns: 200, rows: 45 });
	term.frame.screen.set("fullscreen");
	await term.start();
	const shell = term.frame.shell;
	const workspace = shell.host!.ansiWorkspace!;
	const controller = new BtwController(
		{ ...makeCtx(main), shell, sessionManager },
		{
			async open(create) {
				return workspace.open("btw", (close, rows, columns) => create(close, rows, columns), {
					label: "BTW",
					target: "main",
				});
			},
			close() {
				workspace.close("btw");
			},
		},
	);
	try {
		expect(await controller.start("")).toBe(true);
		await term.waitFor(rows => rows[1]?.includes("Start this conversation with a question.") === true);
		term.type("/new");
		term.press("enter");
		await term.waitFor(rows => rows[1]?.includes("Start this conversation with a question.") === true, 2000);
		const collapsed = term.screen().map(row => row.slice(100));
		expect(collapsed[0]).toMatch(/^┃● BTW · 1 thread · BTW · focused/);
		expect(collapsed.at(-2)).toMatch(/^┃│╭.*Sonnet 4\.5.*╮$/);
		expect(collapsed.at(-1)).not.toContain("Ask a side question…");
		expect(collapsed.join("\n")).not.toMatch(/Threads.*New|Read-only/);
		term.press("alt+t");
		await term.waitFor(rows => /^┃ ▸ ○ BTW\s+│ Start this conversation/.test(rows[1]?.slice(100) ?? ""), 2000);
		expect(term.screen().at(-1)?.slice(100)).toMatch(/^┃ \[ \+ New BTW \]\s+│╰/);
		expect(workspace.focus("main")).toBe(true);
		await term.waitFor(rows => rows.at(-1)?.slice(100).includes("Ask a side question…") === true, 2000);
	} finally {
		await controller.dispose();
		await shell.stop();
		await main.dispose();
		term.dispose();
		auth.close();
	}
});

it("opens a durable BTW pane, continues a quick answer once, and restores each draft without routing to Main", async () => {
	using temp = TempDir.createSync("@pi-btw-workspace-");
	const cwd = temp.path();
	const auth = createInMemoryAuthStorage();
	const registry = new ModelRegistry(auth, path.join(cwd, "models.yml"));
	auth.keys.setRuntime("anthropic", "test-key");
	const model = registry.find("anthropic", "claude-sonnet-4-5")!;
	const releaseReply = Promise.withResolvers<void>();
	const releaseInterrupted = Promise.withResolvers<void>();
	const releaseTool = Promise.withResolvers<void>();
	const sideInputArrived = Promise.withResolvers<void>();
	const releaseSideInput = Promise.withResolvers<void>();
	const sideSessionStarted = vi.fn();
	const lookup: AgentTool = {
		name: "web_search",
		label: "Search",
		description: "Search a fixture collection",
		approval: "read",
		parameters: type({ query: "string" }),
		async execute(_id, _args, _signal, update) {
			update?.({ content: [{ type: "text", text: "Looking up the side topic" }] });
			await releaseTool.promise;
			return { content: [{ type: "text", text: "Completed the side lookup" }] };
		},
	};
	const releaseCompaction = Promise.withResolvers<void>();
	const compactionStarted = Promise.withResolvers<AgentSession>();
	const mock = createMockModel({
		handler: async context => {
			const input = context.messages.findLast(message => message.role === "user")?.content;
			const text =
				typeof input === "string"
					? input
					: input?.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
			if (text === "wait before yielding") await releaseReply.promise;
			if (text === "wait before interruption") await releaseInterrupted.promise;
			if (text === "find side topic" && context.messages.at(-1)?.role !== "toolResult") {
				return {
					content: [{ type: "toolCall", id: "side-lookup", name: lookup.name, arguments: { query: text } }],
				};
			}
			return { content: [`reply for ${text}`] };
		},
	});
	const sessionManager = SessionManager.create(cwd, cwd, undefined, { suppressBreadcrumb: true });
	sessionManager.appendMessage({ role: "user", content: "Only Main sees this", timestamp: 1 });
	const main = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Main instructions"], tools: [lookup] } }),
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "title.generator": "tiny" }),
		modelRegistry: registry,
		sideStreamFn: mock.stream,
		toolRegistry: new Map([[lookup.name, lookup]]),
		builtInToolNames: new Set([lookup.name]),
		preparedExtensions: [
			{
				path: "side-input",
				resolvedPath: "side-input",
				error: null,
				factory: api => {
					api.on("session_start", () => {
						sideSessionStarted();
					});
					api.on("input", event => {
						if (event.text === "consume side input") return { handled: true };
						if (event.text === "hold side input") {
							sideInputArrived.resolve();
							return releaseSideInput.promise.then(() => ({ handled: true as const }));
						}
						if (event.text === "/queue rewrite side input")
							return { text: "/queue follow-up in the first topic" };
					});
				},
			},
		],
	});
	const generateTitle = vi.spyOn(AgentSession.prototype, "generateTitle").mockResolvedValue(null);
	const compact = vi.spyOn(AgentSession.prototype, "compact").mockImplementation(async function (this: AgentSession) {
		compactionStarted.resolve(this);
		await releaseCompaction.promise;
		return { summary: "test summary", tokensBefore: 100, firstKeptEntryId: this.sessionManager.getLeafId()! };
	});
	const delivered = Promise.withResolvers<void>();
	const handoff = vi.spyOn(main, "sendUserMessage").mockImplementation(async () => delivered.resolve());
	const showError = vi.fn();
	const ctx = { ...makeCtx(main), sessionManager, showError };
	let mounted: NativeWorkspaceSurface | undefined;
	let nativeSupports: ((kind: string) => boolean) | undefined;
	const adapter: BtwWorkspaceAdapter = {
		async open(create) {
			mounted ??= create(
				() => adapter.close(),
				() => 24,
				() => 80,
				nativeSupports,
			);
			return true;
		},
		close() {
			const view = mounted;
			mounted = undefined;
			view?.surface.dispose();
			view?.dispose?.();
		},
	};
	const press = (id: string, more?: { afterPaste?: boolean }): boolean => {
		const key = keyEvent(id, more);
		const replay = () => mounted?.surface.focused()?.handlers.onKey?.(key) ?? false;
		return mounted?.intercept?.({ type: "key", key }, replay) || replay();
	};
	const send = (text: string) => {
		mounted?.surface.focused()?.handlers.onSend?.(text, { type: "send", key: "", text });
	};
	const dock = () => mounted?.surface.dock() ?? [];
	const dockNode = (predicate: (node: UiNode) => boolean): UiNode | undefined => {
		const pending = [...dock()];
		for (const node of pending) {
			if (predicate(node)) return node;
			pending.push(...node.children());
		}
		return undefined;
	};
	const click = (node: UiNode, act: string) => {
		const path = pathTo(dock(), node);
		return bubbleEvent(path, { type: "action", key: keypathOf(path), act, mods: [] });
	};
	const draw = () =>
		[...(mounted?.surface.main() ?? []), ...(mounted?.surface.dock() ?? []), ...(mounted?.surface.layer() ?? [])]
			.map(node => nodeText(node))
			.join("\n");
	const header = () =>
		mounted
			?.titleDetail?.(true, 120)
			.map(part => part.t)
			.join("") ?? "";
	const drawn = async (text: string, expectSettled = false): Promise<void> => {
		const deadline = performance.now() + 1500;
		while (performance.now() < deadline) {
			if ((draw().includes(text) || header().includes(text)) && (!expectSettled || !header().includes("streaming")))
				break;
			await yieldToIo();
		}
		if (expectSettled) expect(header()).not.toContain("streaming");
		expect(`${header()}\n${draw()}`).toContain(text);
	};
	let controller = new BtwController(ctx, adapter);
	try {
		expect(await controller.start("")).toBe(true);
		await yieldToIo();
		expect(sideSessionStarted).not.toHaveBeenCalled();
		expect(mock.calls).toHaveLength(0);
		expect(generateTitle).not.toHaveBeenCalled();
		controller.closeView();
		expect(mounted).toBeUndefined();

		expect(await controller.start("quick question", undefined, "First topic")).toBe(true);
		expect(inlineText(ctx.shell)).toContain("to open thread");
		expect(await controller.handleOpenThread()).toBe(true);
		await drawn("reply for quick question");
		expect(sideSessionStarted).toHaveBeenCalledTimes(1);
		expect(mock.calls).toHaveLength(1);
		expect(inlineText(ctx.shell)).toBe("");

		send("consume side input");
		send("/queue rewrite side input");
		await drawn("reply for follow-up in the first topic", true);
		expect(mock.calls).toHaveLength(2);
		send("/handoff");
		await drawn("Send to Main");
		expect(press("enter", { afterPaste: true })).toBe(true);
		expect(handoff).not.toHaveBeenCalled();
		press("escape");
		expect(handoff).not.toHaveBeenCalled();
		send("/handoff");
		await drawn("Send to Main");
		expect(press("enter")).toBe(true);
		await delivered.promise;
		await drawn("reply for follow-up in the first topic");
		expect(handoff).toHaveBeenCalledTimes(1);
		expect(handoff).toHaveBeenCalledWith(expect.stringContaining("quick question"), { deliverAs: "followUp" });

		send("wait before yielding");
		await drawn("streaming");
		send("->\n1. keep this\n2. edit this");
		await drawn("After yield · edit this");
		expect(press("shift+up")).toBe(true);
		await drawn("edit this");
		expect(draw()).not.toContain("After yield · edit this");
		send("->\n1. /compact review\n2. held for review");
		await drawn("After compaction · held for review");
		let heldAction = "";
		const heldEdit = dockNode(node => {
			const actions = node.props().actions;
			if (!actions || typeof actions !== "object" || !("click" in actions)) return false;
			if (typeof actions.click !== "string" || !actions.click.includes("/held:")) return false;
			heldAction = actions.click;
			return true;
		});
		expect(click(heldEdit!, heldAction)).toBe(true);
		await drawn("/queue /compact review");
		expect(draw()).toContain("held for review");
		expect(draw()).not.toContain("After compaction · held for review");
		expect(draw()).toContain("After yield · keep this");
		send("/queue /compact inspect");
		await drawn("Compaction queued · /compact inspect");
		send("held after compact");
		await drawn("After compaction · held after compact");
		expect(compact).not.toHaveBeenCalled();
		releaseReply.resolve();
		const child = await compactionStarted.promise;
		expect(child).not.toBe(main);
		expect(compact).toHaveBeenCalledTimes(1);
		expect(compact.mock.calls[0]?.[0]).toBe("inspect");
		expect(draw()).toContain("reply for keep this");
		child.setThinkingLevel(Effort.High);
		const sideRunner = child.extensionRunner!;
		expect(sideRunner.hasUI()).toBe(false);
		sideRunner.getUIContext().setStatus("fixture", "First topic extension status");
		expect(draw()).toContain("First topic extension status");
		sideRunner.getUIContext().setWidget("fixture", ["First topic extension widget"], { placement: "belowEditor" });
		expect(draw()).toContain("First topic extension widget");
		await yieldToIo();
		const modelStatus = dockNode(node => node.props().role === "omp.status.model");
		expect((modelStatus?.props() as TspSegProps | undefined)?.spans).toContainEqual({ t: "high", s: "thinkingHigh" });
		expect(draw()).not.toContain("reply for held after compact");
		const newer = "unsent while compacting";
		mounted?.surface.focused()?.handlers.onEdit?.({
			from: 0,
			to: 0,
			text: newer,
			cursor: newer.length,
			len: 0,
			type: "edit",
			key: "",
		});
		await drawn(newer);
		controller.closeView();
		sideRunner.getUIContext().setWidget("fixture", ["Widget updated while closed"], { placement: "aboveEditor" });
		releaseCompaction.resolve();
		const sendDeadline = performance.now() + 1500;
		while (mock.calls.length < 5 && performance.now() < sendDeadline) await yieldToIo();
		expect(mock.calls).toHaveLength(5);
		await child.waitForIdle();
		expect(await controller.start("")).toBe(true);
		expect(press("tab")).toBe(true);
		await drawn("reply for held after compact", true);
		await drawn(newer);
		expect(draw()).toContain("Widget updated while closed");
		expect(draw()).not.toContain("First topic extension widget");
		expect(handoff).toHaveBeenCalledTimes(1);

		send("/tree");
		await drawn("Session Tree");
		expect(draw()).not.toContain("Only Main sees this");
		expect(mounted?.surface.focused()?.kind).toBe("picker");
		const earlier = child.sessionManager
			.getBranch()
			.find(entry => entry.type === "message" && entry.message.role === "assistant");
		expect(earlier).toBeDefined();
		mounted?.surface.focused()?.handlers.onActivate?.(earlier!.id, { type: "activate", key: "", item: earlier!.id });
		const deadline = performance.now() + 1500;
		while (
			(child.sessionManager.getLeafId() !== earlier!.id || draw().includes("reply for held after compact")) &&
			performance.now() < deadline
		)
			await yieldToIo();
		expect(child.sessionManager.getLeafId()).toBe(earlier!.id);
		await drawn("reply for quick question", true);
		expect(draw()).not.toContain("Session Tree");
		expect(draw()).not.toContain("reply for held after compact");
		expect(handoff).toHaveBeenCalledTimes(1);

		send("wait before interruption");
		await drawn("streaming");
		for (const command of ["/stop", "/retry"]) {
			const invalid = `${command} unexpected`;
			send(invalid);
			expect(showError).toHaveBeenLastCalledWith(expect.stringContaining(`Usage: ${command}`));
			expect(nodeText(mounted!.surface.focused()!)).toContain(invalid);
			expect(header()).toContain("streaming");
		}
		showError.mockClear();
		mounted?.surface.focused()?.handlers.onEdit?.({
			from: 0,
			to: "/retry unexpected".length,
			text: "",
			cursor: 0,
			len: "/retry unexpected".length,
			type: "edit",
			key: "",
		});
		send("/queue pending to take back");
		await drawn("After yield · pending to take back");
		expect(press("escape")).toBe(true);
		releaseInterrupted.resolve();
		await drawn("pending to take back", true);
		expect(nodeText(mounted!.surface.focused()!)).toContain("pending to take back");
		expect(draw()).not.toContain("After yield · pending to take back");

		const draft = "draft only in first";
		const loadSecond = vi.spyOn(BtwManager.prototype, "session");
		send("/new second question");
		await drawn("reply for second question");
		expect(draw()).not.toContain("reply for quick question");
		expect(mock.calls).toHaveLength(7);
		const second = await loadSecond.mock.results.at(-1)?.value;
		loadSecond.mockRestore();
		if (!(second instanceof AgentSession)) throw new Error("Second BTW session did not start");
		expect(draw()).not.toContain("First topic extension status");
		expect(draw()).not.toContain("Widget updated while closed");
		press("tab");
		await drawn("reply for quick question");
		expect(draw()).toContain("Widget updated while closed");
		sideRunner.getUIContext().setWidget("fixture", undefined);
		expect(draw()).not.toContain("Widget updated while closed");

		const resumed: AgentSession[] = [];
		child.recordAgentsPaused(["Main"]);
		second.recordAgentsPaused(["Main"]);
		const resume = vi.spyOn(AgentSession.prototype, "continuePausedAgents").mockImplementation(async function (
			this: AgentSession,
		) {
			resumed.push(this);
			recordAgentsContinued(this.sessionManager, ["Main"], 1);
			return { continued: 1, skipped: [], complete: true };
		});
		const paneResume = Promise.withResolvers<void>();
		const status = vi.spyOn(ctx, "showStatus").mockImplementationOnce(() => paneResume.resolve());
		try {
			send("/continue");
			await paneResume.promise;
			expect(resumed).toHaveLength(1);
			expect(resumed[0]).toBe(child);
			resumed.length = 0;
			expect(await controller.getPausedExitParticipants()[0]!.continuePaused()).toMatchObject({ continued: 1 });
			expect(resumed).toEqual([second]);
		} finally {
			status.mockRestore();
			resume.mockRestore();
		}

		send("find side topic");
		await drawn("Looking up the side topic");
		releaseTool.resolve();
		await drawn("Completed the side lookup", true);
		expect(draw()).not.toContain("Looking up the side topic");
		expect(draw().match(/Completed the side lookup/g)).toHaveLength(1);
		mounted?.surface
			.focused()
			?.handlers.onEdit?.({ from: 0, to: 0, text: draft, cursor: draft.length, len: 0, type: "edit", key: "" });
		await controller.dispose();
		expect(mounted).toBeUndefined();
		controller = new BtwController(ctx, adapter);
		expect(await controller.start("")).toBe(true);
		expect(press("alt+shift+d")).toBe(true);
		await drawn("reply for second question");
		expect(press("shift+tab")).toBe(true);
		await drawn(draft);
		vi.useFakeTimers();
		try {
			const rail = mounted!.ansiRail!;
			const layout = () => rail.layout(80);
			const point = (
				action: MouseEvent["action"],
				row: number,
				col: number,
				button: MouseEvent["button"] = "none",
			) => rail.pointer({ action, row, col, button, mods: [] }, layout().width);
			expect(layout()).toEqual({ width: 1, inset: 1 });
			point("move", 11, 0);
			vi.advanceTimersByTime(40);
			const opening = layout().width;
			expect(opening).toBeGreaterThan(1);
			expect(layout().inset).toBe(1);
			point("move", 1, 4);
			expect(draw()).toContain("reply for second question");
			expect(header()).toContain("second question · preview");
			expect(layout().inset).toBe(1);
			const peek = nodeText(rail.node, layout().width).split("\n");
			expect(peek[1]).toMatch(/^│ › ○ second ques…│$/);
			expect(peek[11]).toMatch(/^▶\s+│$/);
			expect(draw()).toContain(draft);
			rail.leave();
			vi.advanceTimersByTime(175);
			expect(draw()).toContain("reply for quick question");
			expect(header()).not.toContain("preview");
			const closing = layout().width;
			expect(closing).toBeGreaterThan(1);
			// A click can pin the rail while it is sliding away without jumping to either endpoint.
			point("press", 11, 0, "left");
			expect(layout()).toEqual({ width: closing - 1, inset: 1 }); // The peek-only divider disappears.
			vi.advanceTimersByTime(120);
			expect(layout().inset).toBe(layout().width);
			point("press", 1, 4, "left");
			expect(header()).toContain("second question · focused");
			expect(draw()).not.toContain(draft);
			expect(layout().inset).toBeGreaterThan(1);
			point("press", 0, 4, "left");
			expect(draw()).toContain(draft);
			point("press", 11, layout().width - 1, "left");
			vi.advanceTimersByTime(120);
			expect(layout()).toEqual({ width: 1, inset: 1 });
		} finally {
			vi.useRealTimers();
		}

		controller.closeView();
		nativeSupports = () => false;
		expect(await controller.start("")).toBe(true);
		expect(press("tab")).toBe(true);
		const fallback = dockNode(node => node.props().title === "Thread actions");
		expect(fallback).toBeDefined();
		expect(click(fallback!, "more")).toBe(true);
		expect(mounted?.surface.focused()?.kind).toBe("picker");
		expect(draw()).toContain("Delete thread");
		controller.closeView();

		nativeSupports = kind => kind === "menu";
		expect(await controller.start("")).toBe(true);
		expect(press("tab")).toBe(true);
		const menu = dockNode(node => node.kind === "menu");
		expect(menu).toBeDefined();
		expect((menu!.props() as TspMenuProps).items).toContainEqual({
			id: "delete",
			label: "Delete thread",
			danger: true,
		});
		const openMenu = () => {
			const path = pathTo(dock(), menu!);
			expect(bubbleEvent(path, { type: "toggle", key: keypathOf(path), collapsed: false })).toBe(true);
			expect((menu!.props() as TspMenuProps).open).toBe(true);
		};
		openMenu();
		expect(press("escape")).toBe(true);
		expect((menu!.props() as TspMenuProps).open).toBe(false);
		expect(mounted).toBeDefined();
		openMenu();
		expect(press("up")).toBe(true);
		expect((menu!.props() as TspMenuProps).active).toBe("delete");
		expect(press("down")).toBe(true);
		expect((menu!.props() as TspMenuProps).active).toBe("copy");
		expect(press("up")).toBe(true);
		const removeThread = vi.spyOn(BtwManager.prototype, "remove");
		expect(press("enter")).toBe(true);
		const removal = removeThread.mock.results[0];
		removeThread.mockRestore();
		if (removal?.type !== "return") throw new Error("expected Enter to start deleting the BTW thread");
		expect(await removal.value).toBe(true);
		expect(draw()).toContain("reply for second question");
		expect(draw()).not.toContain("First topic");

		const clickNew = () =>
			click(
				dockNode(node => node.props().title === "New")!,
				"new",
			);
		expect(clickNew()).toBe(true);
		expect(draw()).not.toContain("reply for second question");
		const close = dockNode(node => node.props().title === "Close")!;
		expect(click(close, "close")).toBe(true);
		expect(mounted).toBeUndefined();
		expect(await controller.start("")).toBe(true);
		expect(draw()).not.toContain("reply for second question");
		expect(clickNew()).toBe(true);
		send("hold side input");
		await sideInputArrived.promise;
		const move = vi.fn(async () => false);
		await controller.withSessionMove(move);
		expect(move).not.toHaveBeenCalled();
		agentPauseGate.pause();
		try {
			expect(agentPauseGate.ready).toBe(false);
		} finally {
			agentPauseGate.resume();
		}
		controller.closeView();
		expect(await controller.start("")).toBe(true);
		expect(draw()).not.toContain("reply for second question");
		releaseSideInput.resolve();
		await yieldToIo();
		const blankDraft = "unsent first question";
		mounted?.surface.focused()?.handlers.onEdit?.({
			from: 0,
			to: 0,
			text: blankDraft,
			cursor: blankDraft.length,
			len: 0,
			type: "edit",
			key: "",
		});
		controller.closeView();
		expect(await controller.start("")).toBe(true);
		expect(draw()).toContain(blankDraft);
		await controller.dispose();
		const records = await BtwSessionStore.readRecords(sessionManager.getArtifactsDir()!, cwd);
		expect(records.map(record => record.turns.map(turn => turn.input))).toEqual([["second question"], []]);
		expect(records.find(record => record.turns.length === 0)?.draft).toBe(blankDraft);
		expect(
			sessionManager
				.getBranch()
				.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message] : [])),
		).toEqual([expect.objectContaining({ content: "Only Main sees this" })]);
		expect(showError.mock.calls).toEqual([]);
	} finally {
		releaseInterrupted.resolve();
		releaseTool.resolve();
		releaseReply.resolve();
		releaseCompaction.resolve();
		releaseSideInput.resolve();
		compact.mockRestore();
		generateTitle.mockRestore();
		await controller.dispose();
		await main.dispose();
		auth.close();
	}
});
