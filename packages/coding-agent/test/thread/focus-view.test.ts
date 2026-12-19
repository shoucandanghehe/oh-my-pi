/**
 * The TUI's focused-agent view over a session homed on a subagent worker: the
 * real focus controller, composer submit path, and status line drive the main
 * thread's `RemoteAgentSession` mirror of a real worker-homed `AgentSession`.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { startHost } from "@oh-my-pi/pi-tui";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { isRecord } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { InternalUrlRouter } from "../../src/internal-urls";
import { mountAgentWorkspacePane } from "../../src/modes/agent-workspace-pane";
import { InputController } from "../../src/modes/controllers/input-controller";
import { SessionFocusController } from "../../src/modes/controllers/session-focus-controller";
import { SessionStatusLine } from "../../src/modes/interactive/status-line";
import type { InteractiveModeContext } from "../../src/modes/types";
import { conversationPosition } from "../../src/modes/utils/conversation-position";
import { AgentPaneDraft } from "../../src/modes/view-model/prompt/agent-pane-draft";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSessionEvent } from "../../src/session/agent-session-events";
import type { AgentViewSession } from "../../src/session/agent-session-handle";
import { AuthStorage } from "../../src/session/auth-storage";
import type { RestoredQueuedMessage } from "../../src/session/agent-session-types";
import { sessionCommandQueue } from "../../src/session/session-command-queue";
import type { SessionEntriesDelta, SessionRestorableQueue } from "../../src/thread/session-mirror";
import type { RemoteAgentSession } from "../../src/thread/remote-agent-session";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { authService } from "../../src/thread/services/auth";
import { identityThreadService } from "../../src/thread/services/identity";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import { cfgTasksTodoClearDelay } from "../../src/tools/settings";
import { TODO_HUD_STATE_CUSTOM_TYPE } from "../../src/tools/todo";
import { Composer } from "../../src/ui/composer/composer";
import { statusSegs } from "../../src/ui/status/status-line";
import type { FocusProbe, FocusProbeGlobals } from "../fixtures/focus-view-worker";
import { nodeText } from "../helpers/btw-ui";
import { findKind } from "../helpers/overlay-terminal";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";
import { mirrorOf as mirrorOfSession, useAgentGlobals, waitFor } from "../helpers/t-coding-agen-34";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const cleanups = useAgentGlobals();
let settingsState: SettingsTestState | undefined;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
});

/** Main registry the worker sessions are built over (their worker registry mirrors it). */
async function mainRegistry(): Promise<ModelRegistry> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-focus-view-"));
	const modelsPath = path.join(dir, "models.json");
	await Bun.write(modelsPath, JSON.stringify({ providers: {} }));
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	cleanups.push(async () => {
		authStorage.close();
		await fs.rm(dir, { recursive: true, force: true });
	});
	return new ModelRegistry(authStorage, modelsPath, { cacheDbPath: path.join(dir, "models.db") });
}

async function startWorker(): Promise<FocusProbe> {
	const probe = Promise.withResolvers<FocusProbe>();
	const probeService: ThreadService = {
		name: "focus-probe",
		globals: (): FocusProbeGlobals => ({ ready: received => probe.resolve(received) }),
	};
	const worker = new SubagentWorker({
		entry: new URL("../fixtures/focus-view-worker.ts", import.meta.url),
		services: [identityThreadService, agentsThreadService, authService, probeService],
		initTimeoutMs: 60_000,
	});
	cleanups.push(() => worker.terminate("test end"));
	await worker.ready;
	return probe.promise;
}

function mirrorOf(id: string): RemoteAgentSession {
	return mirrorOfSession(AgentRegistry.global().get(id)?.session);
}

function textOf(message: AgentMessage | null | undefined): string {
	if (!message || !("content" in message)) return "";
	const content: unknown = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const block of content) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") text += block.text;
	}
	return text;
}

interface FocusHarness {
	controller: SessionFocusController;
	events: AgentSessionEvent[];
	/** Mirror `isStreaming` as each `agent_start` reached the view (the state patch must precede the event). */
	streamingAtAgentStart: boolean[];
	transcripts: Array<Array<{ role: string; text: string }>>;
	statusSessions: AgentViewSession[];
	todoSources: AgentViewSession[];
}

/** The focus controller over a minimal interactive context that records what the view received. */
function focusHarness(): FocusHarness {
	const events: AgentSessionEvent[] = [];
	const streamingAtAgentStart: boolean[] = [];
	const transcripts: Array<Array<{ role: string; text: string }>> = [];
	const statusSessions: AgentViewSession[] = [];
	const todoSources: AgentViewSession[] = [];
	const main = {
		isStreaming: false,
		agent: { state: { streamMessage: null } },
		subscribe: () => () => {},
		settleInFlightMessagePersistence: async () => {},
		activeToolExecutionUpdates: () => [],
	};
	const focus: { controller?: SessionFocusController } = {};
	const ctx = {
		session: main,
		get viewSession() {
			return focus.controller?.target ?? main;
		},
		unsubscribe: undefined,
		eventController: {
			handleEvent: async (event: AgentSessionEvent) => {
				if (event.type === "agent_start")
					streamingAtAgentStart.push(focus.controller?.target?.isStreaming === true);
				events.push(event);
			},
			resetTranscriptAnchors() {},
			watchRequests() {},
			restorePendingReply() {},
			async syncAssistantMessage() {},
			restorePendingToolResults() {},
			runSerialized: (run: () => Promise<void>) => run(),
			markViewIdle() {},
			retargetView() {},
			compactionWorkingSpec: () => undefined,
			clearStaleAutoCompactionSpec() {},
			watchCompactionRows() {},
		},
		statusLine: {
			setSession: (session: AgentViewSession) => {
				statusSessions.push(session);
			},
			refresh() {},
		},
		hud: {
			status: { background: { inView: { set() {} } } },
			jobs: { inView: { set() {} } },
			tangents: { viewed: { set() {} } },
		},
		clearWorking: () => false,
		parkView() {},
		clearTransientSessionUi() {},
		renderInitialMessages: async () => {
			const view = focus.controller?.target;
			if (!view) return;
			transcripts.push(
				view.buildTranscriptSessionContext().messages.map(message => ({
					role: message.role,
					text: textOf(message),
				})),
			);
		},
		reloadTodos: async (source: AgentViewSession) => {
			todoSources.push(source);
		},
		updatePendingMessagesDisplay() {},
		updateEditorBorderColor() {},
		syncIdleMaintenanceView() {},
		showStatus() {},
		collabGuest: undefined,
	} as unknown as InteractiveModeContext;
	const controller = new SessionFocusController(ctx, AgentRegistry.global(), () => AgentLifecycleManager.global());
	focus.controller = controller;
	cleanups.push(() => controller.dispose());
	return { controller, events, streamingAtAgentStart, transcripts, statusSessions, todoSources };
}

/** The composer's submit path with `view` focused, as `InputController` dispatches it. */
function composerFor(view: AgentViewSession, focusedAgentId: string) {
	const showError = vi.fn();
	const editor = new Composer();
	const ctx = {
		composer: editor,
		settings: Settings.isolated(),
		isGuidedGoalInterviewActive: () => false,
		session: { isStreaming: false, isCompacting: false, extensionRunner: undefined, queuedMessageCount: 0 },
		viewSession: view,
		focusedAgentId,
		compactionQueuedMessages: [],
		locallySubmittedUserSignatures: new Set<string>(),
		showError,
		updatePendingMessagesDisplay() {},
		withLocalSubmission: async <T>(_text: string, fn: () => Promise<T>) => fn(),
	} as unknown as InteractiveModeContext;
	const controller = new InputController(ctx);
	controller.setupEditorSubmitHandler();
	return {
		showError,
		async submit(text: string): Promise<void> {
			editor.setText(text);
			editor.submit();
			await controller.waitForSubmissionDispatches();
		},
	};
}

describe("focused view of a worker-homed agent session", () => {
	it("prewarms only the session homed on the targeted worker", async () => {
		const probe = await startWorker();
		const registry = await mainRegistry();
		await probe.open("W1", registry, {});
		await probe.open("W2", registry, {});

		mirrorOf("W1").prewarmModelConnection();

		expect((await probe.report("W1")).prewarmCount).toBe(1);
		expect((await probe.report("W2")).prewarmCount).toBe(0);
	});

	it("runs a focused BTW on the owner's Worker and returns both checkpoint callbacks and text", async () => {
		const probe = await startWorker();
		const registry = await mainRegistry();
		await probe.open("W1", registry, {});
		await probe.prompt("W1", "worker-only context");

		const events: string[] = [];
		const result = await mirrorOf("W1").runBtwTurn({
			question: "private side question",
			conversationKey: "worker-btw-test",
			source: { threadKey: "worker-test-topic", threadTitle: "Worker BTW" },
			signal: new AbortController().signal,
			onTextDelta: text => events.push(`text:${text}`),
			onCheckpoint: async (checkpoint, phase) => {
				expect(checkpoint.baseMessages.map(textOf)).toContain("worker-only context");
				expect(checkpoint.turns.map(turn => turn.input)).toEqual(
					phase === "frozen" ? [] : ["private side question"],
				);
				events.push(phase);
			},
		});
		expect(result.replyText).toBe("ok");
		expect(events).toEqual(["frozen", "text:ok", "terminal"]);
		expect((await probe.report("W1")).userTexts).toEqual(["worker-only context"]);
	});

	it("submits pane input through the owning worker and shows that worker's extension presentation", async () => {
		const probe = await startWorker();
		const registry = await mainRegistry();
		await probe.open("W1", registry, {});
		await probe.open("W2", registry, {});
		const pane = mountAgentWorkspacePane({
			agentId: "W1",
			close: () => {},
			rows: () => 24,
			columns: () => 100,
			registry: AgentRegistry.global(),
			lifecycle: AgentLifecycleManager.global(),
			settings: Settings.instance,
			draft: new AgentPaneDraft(),
			isCurrent: () => true,
			knownCommand: () => false,
		});
		cleanups.push(() => {
			pane.dispose?.();
			pane.surface.dispose();
		});
		const term = memoryTerminal({ columns: 100, rows: 24 });
		const host = await startHost({
			surface: pane.surface,
			theme: currentTheme,
			driver: term.options,
			native: false,
		});
		cleanups.push(() => host.stop());
		term.feed("owner:my draft");
		term.feed("\r");
		await waitFor(async () => (await probe.report("W1")).userTexts.length > 0);
		expect((await probe.report("W1")).userTexts).toEqual(["W1 handled my draft"]);
		expect((await probe.report("W2")).userTexts).toEqual([]);
		const dock = () =>
			pane.surface
				.dock()
				.map(node => nodeText(node))
				.join("\n");
		const worker = mirrorOf("W1").presentation;
		await waitFor(() => worker.getPresentation().statuses.size > 0, 2000);
		expect(dock()).toContain("W1 extension widget");
		expect(dock()).toContain("W1 extension status");
		const shimmer = () =>
			pane.surface
				.dock()
				.map(node => findKind(node, "shimmer"))
				.find(Boolean);
		expect(nodeText(shimmer())).toContain("W1 live my draft");
		term.feed("owner:next");
		term.feed("\r");
		await waitFor(() => nodeText(shimmer()).includes("W1 live next"));
		term.feed("owner:final");
		term.feed("\r");
		await waitFor(() => dock().includes("W1 final rate"));
		expect(shimmer()).toBeUndefined();
		expect(dock()).not.toContain("plain meter");
		term.feed("owner:clear");
		term.feed("\r");
		await waitFor(async () => (await probe.report("W1")).userTexts.includes("W1 handled clear"));
		await waitFor(() => worker.getPresentation().statuses.size === 0, 2000);
		expect(dock()).not.toContain("W1 extension widget");
		expect(dock()).not.toContain("W1 final rate");
		expect(dock()).not.toContain("W1 extension status");
	});

	it("attaches, rebuilds the transcript, streams deltas in order, and steers from the composer", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		await probe.prompt("W1", "first question");
		const remote = mirrorOf("W1");
		const view = focusHarness();

		// Before the first watch, the worker has not published the view's entry list.
		expect((await InternalUrlRouter.instance().resolve("history://W1")).content).toContain("first question");
		await view.controller.focusAgent("W1");
		expect(view.controller.target).toBe(remote);
		expect(view.statusSessions).toEqual([remote]);
		expect(view.todoSources).toEqual([remote]);
		expect(view.transcripts).toEqual([
			[
				{ role: "user", text: "first question" },
				{ role: "assistant", text: "ok" },
			],
		]);

		const running = probe.prompt("W1", "[hold] stream please");
		await waitFor(() =>
			view.events.some(event => event.type === "message_update" && textOf(event.message) === "Hel"),
		);
		expect(view.streamingAtAgentStart).toEqual([true]);
		expect(remote.isStreaming).toBe(true);
		expect(textOf(remote.agent.state.streamMessage)).toBe("Hel");

		const composer = composerFor(remote, "W1");
		await composer.submit("steer from the composer");
		expect(composer.showError).not.toHaveBeenCalled();
		expect((await probe.report("W1")).steering).toEqual(["steer from the composer"]);
		await waitFor(() => remote.getQueuedMessages().steering.includes("steer from the composer"));

		await probe.release();
		await running;
		await waitFor(() => !remote.isStreaming);
		const updates = view.events.flatMap(event => (event.type === "message_update" ? [textOf(event.message)] : []));
		expect(updates.filter((text, index) => text !== updates[index - 1] && text.startsWith("Hel"))).toEqual([
			"Hel",
			"Hell",
			"Hello",
		]);
		const types = view.events.map(event => event.type);
		expect(types.indexOf("message_start")).toBeLessThan(types.indexOf("message_update"));
		expect(types.lastIndexOf("message_end")).toBeLessThan(types.lastIndexOf("agent_end"));
		expect((await probe.report("W1")).userTexts).toContain("steer from the composer");
		await waitFor(() => remote.getQueuedMessages().steering.length === 0);
		const transcript = remote.buildTranscriptSessionContext().messages.map(message => textOf(message));
		expect(transcript).toContain("Hello");
		expect(transcript).toContain("steer from the composer");
	});

	it("shows live tool arguments and partial results from the worker in one side-pane card", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), { "display.smoothStreaming": false });
		const pane = mountAgentWorkspacePane({
			agentId: "W1",
			close: () => {},
			rows: () => 24,
			columns: () => 100,
			registry: AgentRegistry.global(),
			lifecycle: AgentLifecycleManager.global(),
			settings: Settings.instance,
			draft: new AgentPaneDraft(),
			isCurrent: () => true,
			knownCommand: () => false,
		});
		cleanups.push(() => {
			pane.surface.dispose();
			pane.dispose?.();
		});
		const transcript = () =>
			pane.surface
				.main()
				.map(node => nodeText(node))
				.join("\n");
		const running = probe.prompt("W1", "[tool]");
		void running.catch(() => {}); // Teardown also settles the call when an assertion fails early.
		try {
			await waitFor(() => transcript().includes("worker live prefix"));
			expect(transcript()).toContain("Lookup on worker");
			expect(transcript()).not.toContain("prefix.txt");
			await probe.release();
			await waitFor(() => transcript().includes("Still reading on worker"));
			expect(transcript().match(/Lookup on worker/g)).toHaveLength(1);
			await probe.release();
			await running;
			await waitFor(() => transcript().includes("Worker returned the document"));
			expect(transcript()).not.toContain("Still reading on worker");
			expect(transcript().match(/Lookup on worker/g)).toHaveLength(1);
		} finally {
			await probe.release();
		}
	});

	it("replays an unwatched worker's latest tool preview on attach, then clears it when the tool ends", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");
		const preview = { type: "tool_stream_update" as const, toolCallId: "edit-1", toolName: "edit" };
		await probe.emitToolEvent("W1", { ...preview, update: { marker: "older" } });
		await probe.emitToolEvent("W1", { ...preview, update: { marker: "latest" } });
		expect(remote.activeToolStreamUpdates()).toEqual([]);

		cleanups.push(remote.subscribe(() => {}));
		await waitFor(() => remote.activeToolStreamUpdates().length === 1);
		expect(remote.activeToolStreamUpdates()).toEqual([{ ...preview, update: { marker: "latest" } }]);

		await probe.emitToolEvent("W1", { ...preview, update: { marker: "live" } });
		await waitFor(() =>
			remote.activeToolStreamUpdates().some(({ update }) => isRecord(update) && update.marker === "live"),
		);
		await probe.emitToolEvent("W1", {
			type: "tool_execution_end",
			toolCallId: preview.toolCallId,
			toolName: preview.toolName,
			result: { content: [{ type: "text", text: "done" }], details: {} },
		});
		await waitFor(() => remote.activeToolStreamUpdates().length === 0);
	});

	it("refocuses with the entries the worker appended while unwatched, without re-sending the earlier ones", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		await probe.prompt("W1", "first question");
		const remote = mirrorOf("W1");
		const applyView = remote.applyView.bind(remote);
		const snapshots: Array<SessionEntriesDelta | undefined> = [];
		const onView = vi.spyOn(remote, "applyView").mockImplementation((state, entries, tokenRate) => {
			snapshots.push(entries);
			applyView(state, entries, tokenRate);
		});
		cleanups.push(() => onView.mockRestore());
		const view = focusHarness();

		await view.controller.focusAgent("W1");
		await view.controller.unfocus();
		await probe.prompt("W1", "second question");
		await view.controller.focusAgent("W1");

		expect(view.transcripts.at(-1)).toEqual([
			{ role: "user", text: "first question" },
			{ role: "assistant", text: "ok" },
			{ role: "user", text: "second question" },
			{ role: "assistant", text: "ok" },
		]);
		const refocus = snapshots.at(-1);
		expect(refocus?.kind).toBe("append");
		const shipped = refocus?.entries.flatMap(entry => (entry.type === "message" ? [textOf(entry.message)] : []));
		expect(shipped).toEqual(["second question", "ok"]);
	});

	it("cycles the thinking level on both sides and redraws the status line from the mirror", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");
		const view = focusHarness();
		await view.controller.focusAgent("W1");
		expect(remote.getAvailableEffortSelectors()).toContain(ThinkingLevel.Low);
		remote.setThinkingLevel(ThinkingLevel.Low);
		await waitFor(() => remote.state.thinkingLevel === ThinkingLevel.Low);

		const statusLine = new SessionStatusLine(remote);
		cleanups.push(() => statusLine.dispose());
		statusLine.previewSettings({
			preset: "custom",
			leftSegments: ["model"],
			rightSegments: [],
			separator: "none",
			transparent: true,
		});
		const render = (): string =>
			statusSegs(statusLine.settings(), statusLine.facts())
				.flatMap(seg => seg.spans.map(span => span.t))
				.join("");
		const before = render();
		expect(before).toContain("Sonnet");
		const selectors = remote.getAvailableEffortSelectors();
		const expected = selectors[selectors.indexOf(ThinkingLevel.Low) + 1];
		const next = remote.cycleThinkingLevel();
		expect(next).toBe(expected);
		expect(remote.configuredThinkingLevel()).toBe(next);
		await waitFor(async () => (await probe.report("W1")).configuredThinkingLevel === next);
		await waitFor(() => remote.state.thinkingLevel === next);
		expect(view.events.some(event => event.type === "thinking_level_changed")).toBe(true);
		expect(render()).not.toBe(before);
	});

	it("mirrors the worker's live request trace without a focused view, and routes its restart home", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");

		await probe.beginRequest("W1");
		await waitFor(() => remote.requests.live?.frames === 1);
		expect(remote.requests.live?.provider).toBe("anthropic");
		expect(remote.requests.last?.id).toBe(remote.requests.live?.id);

		// F5 on the mirror asks the worker to fail the attempt, instead of failing a local one twice.
		expect(remote.requests.live?.restart()).toBe(true);
		await waitFor(() => remote.requests.live?.restarting === true);
		expect(await probe.restarting("W1")).toBe(true);

		await probe.endRequest("W1");
		await waitFor(() => remote.requests.live === undefined);
		expect(remote.requests.last?.endedAt).toBeDefined();
	});

	it("mirrors the worker's raw SSE capture into the viewer's source only while subscribed", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");
		const view = focusHarness();
		await view.controller.focusAgent("W1");

		// Nothing crosses while nothing reads the capture.
		await probe.recordRawSse("W1", '{"n":1}');
		expect(remote.rawSseDebugBuffer.snapshot().records).toEqual([]);

		// Subscribing starts the watch and replays what the home already holds.
		const unsubscribe = remote.rawSseDebugBuffer.subscribe(() => {});
		await waitFor(() => remote.rawSseDebugBuffer.snapshot().records.length === 1);
		await probe.recordRawSse("W1", '{"n":2}');
		await waitFor(() => remote.rawSseDebugBuffer.snapshot().records.length === 2);
		expect(remote.rawSseDebugBuffer.toRawText()).toContain('data: {"n":2}');
		unsubscribe();
	});

	it("persists todo HUD writes into the worker session and serves the child's settings on main", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), { "tasks.todoClearDelay": 7 });
		const remote = mirrorOf("W1");
		const view = focusHarness();
		await view.controller.focusAgent("W1");
		expect(cfgTasksTodoClearDelay.get(remote.settings)).toBe(7);

		const phases: TodoPhase[] = [{ name: "Plan", tasks: [{ content: "write test", status: "completed" }] }];
		remote.setTodoPhases(phases);
		expect(remote.getTodoPhases()).toEqual(phases);
		const data = { phases, visibility: "dismissed" };
		remote.sessionManager.appendCustomEntry(TODO_HUD_STATE_CUSTOM_TYPE, data);
		const optimistic = remote.sessionManager.getBranch().at(-1);
		expect(optimistic?.type === "custom" ? optimistic.customType : undefined).toBe(TODO_HUD_STATE_CUSTOM_TYPE);
		await remote.sessionManager.flush();

		const report = await probe.report("W1");
		expect(report.customEntries).toEqual([{ customType: TODO_HUD_STATE_CUSTOM_TYPE, data }]);
		expect(report.todoPhases).toEqual(phases);
		const mirrored = remote.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === TODO_HUD_STATE_CUSTOM_TYPE);
		expect(mirrored).toHaveLength(1);
		expect(mirrored[0]?.id.startsWith("pending:")).toBe(false);
		expect(remote.sessionManager.getLeafId()).toBe(mirrored[0]?.id ?? null);
	});
});

describe("queued messages of a focused worker-homed session", () => {
	/** W1 running a held turn with `text` queued behind it as a follow-up, as the watched mirror shows it. */
	async function followUpBehindHeldTurn(text: string) {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");
		cleanups.push(remote.subscribe(() => {}));
		// Every view patch passes through `onViewPatch`; tests may intercept it and call `applyViewPatch`.
		const applyViewPatch = remote.applyViewPatch.bind(remote);
		let published: SessionRestorableQueue | undefined;
		const onViewPatch = vi.spyOn(remote, "applyViewPatch").mockImplementation(patch => {
			if (patch.restorableQueue) published = patch.restorableQueue;
			applyViewPatch(patch);
		});
		cleanups.push(() => onViewPatch.mockRestore());
		const running = probe.prompt("W1", "[hold] working");
		await waitFor(() => textOf(remote.agent.state.streamMessage) === "Hel");
		await remote.prompt(text, { streamingBehavior: "followUp" });
		await waitFor(() => remote.getQueuedMessages().followUp.includes(text));
		if (!published) throw new Error("the follow-up never reached the mirror");
		return { probe, remote, running, applyViewPatch, onViewPatch, published };
	}

	it("shares one worker-homed compact barrier across views and sends their held input in order", async () => {
		const probe = await startWorker();
		const registry = await mainRegistry();
		await probe.open("W1", registry, {});
		await probe.open("W2", registry, {});
		const remote = mirrorOf("W1");
		const detach = remote.subscribe(() => {});
		cleanups.push(detach);
		const running = probe.prompt("W1", "[hold] pre-compaction turn");
		await waitFor(() => textOf(remote.agent.state.streamMessage) === "Hel");
		const queue = sessionCommandQueue(remote);
		queue.request = { ...conversationPosition(remote.sessionManager), text: "/compact soft", mode: "soft" };
		queue.messages.push({ text: "from first view", mode: "followUp" });
		const compacting = Promise.withResolvers<void>();
		const finishCompact = Promise.withResolvers<void>();
		const restore = vi.fn();
		const changed = () => {};
		const execute = vi.fn(async () => {
			compacting.resolve();
			await finishCompact.promise;
		});
		const host = {
			settleSubmissions: async () => {},
			hasPendingSubmission: () => false,
			isCurrent: () => true,
			restore,
			changed,
			execute,
			flush: () =>
				queue.drain(remote, {
					execute: async message => {
						await remote.prompt(message.text, { streamingBehavior: message.mode });
					},
					restore,
					changed,
				}),
		};
		const watcher = queue.run(remote, host);
		detach(); // The original view can go away without dropping the worker mirror or queue.
		const otherExecute = vi.fn(async () => {});
		const secondWatcher = sessionCommandQueue(remote).run(remote, { ...host, execute: otherExecute });
		try {
			expect((await probe.report("W1")).userTexts).toEqual(["[hold] pre-compaction turn"]);
			expect(execute).not.toHaveBeenCalled();
			await probe.release();
			await running;
			await Promise.race([watcher, compacting.promise]);
			expect(queue.holdsInput).toBe(true);
			queue.messages.push({ text: "from second view", mode: "followUp" });
			expect((await probe.report("W1")).userTexts).toEqual(["[hold] pre-compaction turn"]);
		} finally {
			finishCompact.resolve();
			await Promise.all([watcher, secondWatcher]);
		}
		expect(execute).toHaveBeenCalledTimes(1);
		expect(otherExecute).not.toHaveBeenCalled();
		expect(restore).not.toHaveBeenCalled();
		expect((await probe.report("W1")).userTexts).toEqual([
			"[hold] pre-compaction turn",
			"from first view",
			"from second view",
		]);
		expect((await probe.report("W2")).userTexts).toEqual([]);
	});

	it("takes live steering back into the interrupted worker pane without touching another pane's queue", async () => {
		const probe = await startWorker();
		const registry = await mainRegistry();
		await probe.open("W1", registry, {});
		await probe.open("W2", registry, {});
		const first = mirrorOf("W1");
		const second = mirrorOf("W2");
		cleanups.push(
			first.subscribe(() => {}),
			second.subscribe(() => {}),
		);
		const pane = mountAgentWorkspacePane({
			agentId: "W1",
			close: () => {},
			rows: () => 24,
			columns: () => 100,
			registry: AgentRegistry.global(),
			lifecycle: AgentLifecycleManager.global(),
			settings: Settings.instance,
			draft: new AgentPaneDraft(),
			isCurrent: () => true,
			knownCommand: () => false,
		});
		cleanups.push(() => {
			pane.surface.dispose();
			pane.dispose?.();
		});
		const running = probe.prompt("W1", "[hold] [live]");
		const other = probe.prompt("W2", "[hold] another pane");
		try {
			await waitFor(() => first.isStreaming && second.isStreaming);
			await first.prompt("change direction", { streamingBehavior: "steer" });
			await waitFor(() => first.getQueuedMessages().liveSteered === 1);
			await first.prompt("later follow-up", { streamingBehavior: "followUp" });
			await second.prompt("belongs to the second pane", { streamingBehavior: "followUp" });
			const draft = "keep typing here";
			const editor = pane.surface.focused()!;
			editor.handlers.onEdit?.({ type: "edit", key: "", from: 0, to: 0, text: draft, cursor: draft.length, len: 0 });
			expect(pane.onKey?.({ id: "escape", raw: "\x1b", kind: "press" })).toBe(true);
			await running;
			expect(editor.props()).toMatchObject({ text: "change direction\n\nlater follow-up\n\nkeep typing here" });
			expect(await probe.report("W1")).toMatchObject({ userTexts: ["[hold] [live]"], steering: [], followUp: [] });
			expect(second.isStreaming).toBe(true);
			expect((await probe.report("W2")).followUp).toEqual(["belongs to the second pane"]);
		} finally {
			await probe.release();
			await Promise.allSettled([running, other]);
		}
	});

	it("restores a follow-up popped as the held turn ends, and the worker never delivers it", async () => {
		const { probe, remote, running } = await followUpBehindHeldTurn("take this back");

		// The release reaches the worker first: its turn ends and its loop reaches for the
		// follow-up while main, in the same tick, restores it from a mirror still listing it.
		const released = probe.release();
		expect(remote.popLastQueuedMessage()?.text).toBe("take this back");
		await released;
		await running;

		const report = await probe.report("W1");
		expect(report.userTexts).toEqual(["[hold] working"]);
		expect(report.followUp).toEqual([]);
		await waitFor(() => !remote.isStreaming && remote.getQueuedMessages().followUp.length === 0);
		expect(remote.popLastQueuedMessage()).toBeUndefined();
	});

	it("hands queued input back for a Stop, and the worker never delivers it", async () => {
		const { probe, remote, running } = await followUpBehindHeldTurn("take this back");

		const withdrawn = remote.withdrawQueuedInput();
		const stopped = remote.abort();
		// Alt+Up before the worker answers must not restore the same message a second time.
		expect(remote.popLastQueuedMessage()).toBeUndefined();
		expect((await withdrawn).map(message => message.text)).toEqual(["take this back"]);
		await Promise.all([stopped, running]);
		expect((await probe.report("W1")).userTexts).toEqual(["[hold] working"]);
	});

	it("does not restore a follow-up the worker claimed before the mirror caught up", async () => {
		const { probe, remote, running, applyViewPatch, onViewPatch } = await followUpBehindHeldTurn("deliver this");
		const popped: Array<RestoredQueuedMessage | undefined> = [];
		onViewPatch.mockImplementation(patch => {
			// The first queue change after the release: the worker has taken the follow-up for
			// delivery, and the mirror, until this patch lands, still lists it.
			if (popped.length === 0 && patch.restorableQueue) popped.push(remote.popLastQueuedMessage());
			applyViewPatch(patch);
		});

		await probe.release();
		await running;

		expect(popped).toEqual([undefined]);
		const report = await probe.report("W1");
		expect(report.userTexts).toEqual(["[hold] working", "deliver this"]);
		expect(report.followUp).toEqual([]);
	});

	it("keeps a restored follow-up unrestorable when a stale queue brings it back as the worker drops it", async () => {
		const { probe, remote, running, applyViewPatch, published } = await followUpBehindHeldTurn("restore me once");
		const restored: Array<string | undefined> = [];
		const claimQueued = remote.claimQueued.bind(remote);
		const onClaim = vi.spyOn(remote, "claimQueued").mockImplementation(ids => {
			if (restored.length === 0) {
				// Alt+Up lands just before the worker's claim; then a queue the worker published
				// before it learned of the restore brings the entry back into the mirror.
				restored.push(remote.popLastQueuedMessage()?.text);
				applyViewPatch({ restorableQueue: published });
			}
			const vetoed = claimQueued(ids);
			// Alt+Up again, before the worker's queue without the dropped entry arrives.
			if (restored.length === 1) restored.push(remote.popLastQueuedMessage()?.text);
			return vetoed;
		});
		cleanups.push(() => onClaim.mockRestore());

		await probe.release();
		await running;

		expect(restored).toEqual(["restore me once", undefined]);
		const report = await probe.report("W1");
		expect(report.userTexts).toEqual(["[hold] working"]);
		expect(report.followUp).toEqual([]);
	});

	it("forgets a restored follow-up the worker had already dropped for good", async () => {
		const { probe, remote, running, published } = await followUpBehindHeldTurn("dropped meanwhile");
		const id = published.followUp.at(-1)?.id;
		if (id === undefined) throw new Error("the follow-up was published without an id");

		// The worker drops the follow-up for good while main restores it from a mirror still listing it.
		const dropped = probe.dropFollowUps("W1");
		expect(remote.popLastQueuedMessage()?.text).toBe("dropped meanwhile");
		await dropped;
		// The worker answered the restore before this report.
		await probe.report("W1");

		// Nothing stays armed against the retired entry: were its id ever claimed, it would pass.
		expect(remote.claimQueued([id])).toEqual([]);
		await probe.release();
		await running;
		expect((await probe.report("W1")).userTexts).toEqual(["[hold] working"]);
	});
});
