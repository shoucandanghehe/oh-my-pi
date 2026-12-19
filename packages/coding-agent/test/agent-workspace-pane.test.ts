import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type AnsiWorkspace, createSurface, jsx, type PresentedFrame, startHost } from "@oh-my-pi/pi-tui";
import { NativeSurfaces, TspConnection } from "@oh-my-pi/pi-tui/native/index";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { SgrState, tokens } from "@oh-my-pi/pi-tui/text/ansi";
import { sliceColumns } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { TspText } from "@oh-my-pi/pi-wire";
import { FakeTern, ManualClock } from "../../tui/test/native/fake-tern";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import type { ExtensionPresentationSource } from "../src/extensibility/extensions/presentation";
import { type AgentWorkspaceSurface, mountAgentWorkspacePane } from "../src/modes/agent-workspace-pane";
import { NativeAgentPanes } from "../src/modes/controllers/native-agent-panes";
import type { NativeWorkspaceView } from "../src/modes/native-workspace/workspace";
import {
	cfgStatusLineCompactThinkingLevel,
	cfgStatusLineLeftSegments,
	cfgStatusLinePreset,
	cfgStatusLineRightSegments,
	cfgStatusLineSegmentOptions,
} from "../src/modes/settings";
import { AgentPaneDraft } from "../src/modes/view-model/prompt/agent-pane-draft";
import { type AgentRef, AgentRegistry } from "../src/registry/agent-registry";
import { AgentSession } from "../src/session/agent-session";
import type { AgentSessionEvent, AgentSessionEventListener } from "../src/session/agent-session-events";
import type { AgentViewSession } from "../src/session/agent-session-handle";
import type { DequeuedMessage, PromptOptions, RestoredQueuedInput } from "../src/session/agent-session-types";
import type { SessionTreeNode } from "../src/session/session-entries";
import { SessionManager } from "../src/session/session-manager";
import { waitFor } from "./collab/helpers/throttled-host";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { initTheme } from "../src/ui/theme/service";
import { keyEvent } from "./helpers/input-harness";
import { createModeTerminal } from "./helpers/mode-terminal";

const PANE_PNG: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
};

async function display(create: (supports: (kind: string) => boolean) => AgentWorkspaceSurface, nativeScroll = true) {
	const tern = new FakeTern(nativeScroll ? {} : { features: [] });
	const clock = new ManualClock();
	const connecting = TspConnection.connect(tern, { clock });
	tern.pump();
	const connection = (await connecting)!;
	const mount = create(kind => connection.hasFeature(kind));
	const renderer: NativeSurfaces = new NativeSurfaces({
		...mount,
		intercept: event => mount.intercept?.(event, () => renderer.dispatch(event)) ?? false,
	});
	renderer.start(connection);
	const doc = [...tern.docs.values()][0]!;
	const refresh = () => {
		tern.pump();
		clock.advance(0);
		tern.pump();
	};
	return {
		doc,
		refresh,
		type(text: string) {
			tern.event({ ev: "edit", sf: doc.root, id: doc.focus!, from: 0, to: 0, text, cursor: text.length, len: 0 });
			refresh();
		},
		press(id: string) {
			tern.input({ type: "key", key: keyEvent(id) });
			refresh();
		},
		paste(text: string) {
			tern.input({ type: "paste", paste: { text } });
			refresh();
		},
		act(act: string, index = 0) {
			const node = [...doc.nodes.values()].filter(
				({ p }) => p.actions && typeof p.actions === "object" && Reflect.get(p.actions, "click") === act,
			)[index];
			if (!node) throw new Error(`No native control for ${act} at index ${index}`);
			tern.event({ ev: "action", sf: doc.root, id: node.id, act });
			refresh();
		},
		toggle(id: string, collapsed: boolean) {
			tern.event({ ev: "toggle", sf: doc.root, id, collapsed });
			refresh();
		},
		resize(cols: number) {
			tern.event({ ev: "resize", cols });
			refresh();
		},
		close() {
			renderer.stop(false);
			connection.close();
			mount.surface.dispose();
			mount.dispose?.();
		},
	};
}

function workspaceAgent(
	id: string,
	options: {
		cwd?: string;
		assistant?: AssistantMessage;
		parkedFile?: string;
		showHub?: () => void;
		nativeScroll?: boolean;
		onInput?: (text: string) => Promise<void>;
	} = {},
) {
	const draft = new AgentPaneDraft();
	const prompts: { text: string; options?: PromptOptions }[] = [];
	const deliveries: string[] = [];
	const copied: string[] = [];
	const messages: AgentMessage[] = [{ role: "user", content: `transcript for ${id}`, timestamp: 0 }];
	if (options.assistant) messages.push(options.assistant);
	const statuses = new Map<string, string>();
	const presentationListeners = new Set<() => void>();
	const presentation: ExtensionPresentationSource = {
		getPresentation: () => ({ widgets: [], statuses }),
		subscribePresentation(listener) {
			presentationListeners.add(listener);
			return () => presentationListeners.delete(listener);
		},
	};
	const settings = Settings.isolated({});
	const model = { ...getBundledModel("anthropic", "claude-sonnet-4-5")!, name: `model-${id}`, contextWindow: 10_000 };
	const claimed: string[] = [];
	const steering: string[] = [];
	const followUp: string[] = [];
	let idleGate: Promise<void> | undefined;
	const state = { streamMessage: null as AssistantMessage | null, pendingToolCalls: new Set<string>() };
	const manager = SessionManager.inMemory(options.cwd ?? process.cwd());
	const listeners = new Set<AgentSessionEventListener>();
	const publish = (event: AgentSessionEvent) => listeners.forEach(listener => listener(event));
	let retryCount = 0;
	let compacted: { instructions?: string; mode?: string } | undefined;
	let compactionGate: Promise<void> | undefined;
	let promptGate: Promise<void> | undefined;
	const compactionStarted = Promise.withResolvers<void>();
	const prompted = Promise.withResolvers<void>();
	let navigated: string | undefined;
	const roots: SessionTreeNode[] = [
		{
			entry: { type: "message", id: "previous", parentId: null, timestamp: "", message: messages[0]! },
			children: [
				{
					entry: {
						type: "message",
						id: "leaf",
						parentId: "previous",
						timestamp: "",
						message: { role: "user", content: "latest agent prompt", timestamp: 1 },
					},
					children: [],
				},
			],
		},
	];
	const session = {
		instanceKey: `thread:${id}`,
		settings,
		model,
		presentation,
		state: { messages, model, thinkingLevel: "high" },
		modelRegistry: { isUsingSubscription: () => false },
		messages,
		agent: { state, getPendingToolResults: () => [] },
		sessionManager: {
			getCwd: () => manager.getCwd(),
			putBlob: manager.putBlob.bind(manager),
			getUsageStatistics: () => ({ input: 1_234, output: 766, cacheRead: 0, cacheWrite: 0, cost: 2.5 }),
			getAssistantCacheStatistics: () => manager.getAssistantCacheStatistics(),
			getForkBaseline: () => undefined,
			getSessionName: () => undefined,
			getSessionId: () => id,
			getLeafId: () => (navigated === "previous" ? null : "leaf"),
			getCompactionCount: () => 0,
			getTree: () => roots,
			getBranch: () => (navigated === "previous" ? [] : roots[0]!.children.map(node => node.entry)),
		},
		hasPausedAgents: () => false,
		get hasInterruptibleInput() {
			return claimed.length + steering.length + followUp.length > 0;
		},
		getAdvisorCost: () => 0,
		isFastModeActive: () => false,
		getPrewalkState: () => undefined,
		getAnthropicSlowModeLabel: () => undefined,
		getAsyncJobSnapshot: () => null,
		getContextUsage: () => ({ tokens: 2_500, contextWindow: 10_000, percent: 25 }),
		prewarmModelConnection: () => {},
		emitInteractiveInput: async (text: string) => options.onInput?.(text),
		get isStreaming() {
			return state.streamMessage !== null || claimed.length > 0;
		},
		get queuedMessageCount() {
			return steering.length + followUp.length;
		},
		getQueuedMessages: () => ({
			steering: [...claimed, ...steering],
			followUp: [...followUp],
			liveSteered: claimed.length,
		}),
		getQueuedMessageEditIds: () => ({
			steering: [...claimed.map(() => undefined), ...steering.map(text => `q:${text}`)],
			followUp: followUp.map(text => `q:${text}`),
		}),
		takeQueuedMessageAt(
			queue: "steering" | "followUp",
			index: number,
			text: string,
			id: string,
		): { text: string } | undefined {
			const messages = queue === "steering" ? steering : followUp;
			const pending = queue === "steering" ? index - claimed.length : index;
			if (messages[pending] !== text || `q:${text}` !== id) return undefined;
			messages.splice(pending, 1);
			return { text };
		},
		popLastQueuedMessage(): DequeuedMessage | undefined {
			const steer = steering.pop();
			if (steer !== undefined) return { text: steer, queue: "steering" };
			const follow = followUp.pop();
			if (follow !== undefined) return { text: follow, queue: "followUp" };
		},
		async interruptAndRestoreQueue(restore: (input: RestoredQueuedInput) => void) {
			restore({
				steering: [...claimed.splice(0), ...steering.splice(0)].map(text => ({ text })),
				followUp: followUp.splice(0).map(text => ({ text })),
			});
		},
		waitForIdle: async () => idleGate,
		subscribe(listener: AgentSessionEventListener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		subscribeRunState: () => () => {},
		waitForAdmittedSubmissions: async () => {},
		waitForRunEnd: async () => {},
		buildTranscriptSessionContext: () => ({ messages: [...messages] }),
		activeToolExecutionUpdates: () => [],
		activeToolStreamUpdates: () => [],
		async prompt(text: string, options?: PromptOptions) {
			prompts.push({ text, options });
			deliveries.push(text);
			options?.onPromptAdmitted?.();
			prompted.resolve();
			await promptGate;
			return true;
		},
		async retry() {
			retryCount++;
			return true;
		},
		async compact(instructions?: string, options?: { mode?: string }) {
			compacted = { instructions, mode: options?.mode };
			deliveries.push(`/compact ${instructions}`);
			compactionStarted.resolve();
			await compactionGate;
		},
		async navigateTree(entryId: string) {
			navigated = entryId;
			return { cancelled: false, editorText: `restored ${id}` };
		},
	} as unknown as AgentViewSession;
	const registry = new AgentRegistry();
	registry.register({
		id,
		displayName: id,
		kind: "sub",
		status: options.parkedFile ? "parked" : "running",
		sessionFile: options.parkedFile,
		session: options.parkedFile ? null : session,
	});
	const mountSurface = (
		close: () => void,
		rows: () => number,
		columns: () => number,
		ansiWorkspace?: AnsiWorkspace,
		nativeSupports?: (kind: string) => boolean,
	) =>
		mountAgentWorkspacePane({
			agentId: id,
			close,
			rows,
			columns,
			nativeSupports,
			ansiWorkspace,
			registry,
			lifecycle: {
				async ensureLive(key) {
					if (key !== id) throw new Error(`Pane changed target to ${key}`);
					return session;
				},
			},
			settings,
			draft,
			isCurrent: () => true,
			knownCommand: text => text.startsWith("/settings"),
			copyText: async text => {
				copied.push(text);
			},
			showHub: options.showHub,
		});
	return {
		messages,
		mountSurface,
		prompts,
		deliveries,
		settings,
		copied,
		setStatus(key: string, text: string) {
			statuses.set(key, text);
			for (const listener of presentationListeners) listener();
		},
		claimed,
		steering,
		followUp,
		holdIdle(gate: Promise<void>) {
			idleGate = gate;
		},
		compactionStarted: compactionStarted.promise,
		prompted: prompted.promise,
		stream(message: AssistantMessage) {
			state.streamMessage = message;
			publish({ type: "message_start", message });
		},
		commit(message: AssistantMessage) {
			state.streamMessage = null;
			messages.push(message);
			publish({ type: "message_end", message });
		},
		holdCompaction(gate: Promise<void>) {
			compactionGate = gate;
		},
		holdPrompt(gate: Promise<void>) {
			promptGate = gate;
		},
		get retries() {
			return retryCount;
		},
		get compaction() {
			return compacted;
		},
		get treeJump() {
			return navigated;
		},
		async mount() {
			return await display(
				nativeSupports =>
					mountSurface(
						() => {},
						() => 32,
						() => 100,
						undefined,
						nativeSupports,
					),
				options.nativeScroll,
			);
		},
	};
}

function answer(text: string, errorMessage?: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "parity",
		model: "agent-fixture",
		usage: {
			input: 22,
			output: 12,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 34,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: errorMessage ? "error" : "stop",
		errorMessage,
		timestamp: 1,
	};
}

test("native agent pane routes Hub shortcuts", async () => {
	let hubOpens = 0;
	const pane = await workspaceAgent("native keys", { showHub: () => hubOpens++ }).mount();
	try {
		pane.press("alt+a");
		pane.press("ctrl+s");
		expect(hubOpens).toBe(2);
	} finally {
		pane.close();
	}
});

// Wait for command dispatch microtasks (not prompt duration or a poll interval).
async function admit(): Promise<void> {
	for (let turn = 0; turn < 8; turn++) await Promise.resolve();
}

test("native agent panes target their own transcript, draft and slash actions after resize and reopen", async () => {
	const first = workspaceAgent("first");
	const second = workspaceAgent("second");
	const left = await first.mount();
	let right = await second.mount();
	try {
		expect(JSON.stringify(left.doc.shape("main"))).toContain("transcript for first");
		expect(JSON.stringify(right.doc.shape("main"))).not.toContain("transcript for first");
		left.type("ask first");
		right.type("keep this draft");
		right.resize(47);
		left.press("enter");
		await admit();
		expect(first.prompts).toEqual([
			{ text: "ask first", options: expect.objectContaining({ streamingBehavior: "steer", runCommands: false }) },
		]);
		expect(second.prompts).toEqual([]);
		expect(right.doc.nodes.get(right.doc.focus!)?.p.text).toBe("keep this draft");
		right.close();
		right = await second.mount();
		expect(right.doc.nodes.get(right.doc.focus!)?.p.text).toBe("keep this draft");
		right.press("enter");
		await admit();
		expect(second.prompts.map(prompt => prompt.text)).toEqual(["keep this draft"]);
		right.type("/queue 1. first queued\n2. second queued");
		right.press("enter");
		await admit();
		expect(second.prompts[1]).toEqual({
			text: "first queued",
			options: expect.objectContaining({ streamingBehavior: "followUp", followUps: ["second queued"] }),
		});
		left.type("/retry");
		left.press("enter");
		await admit();
		expect(first.retries).toBe(1);
		expect(second.retries).toBe(0);
		right.type("/compact soft keep evidence");
		right.press("enter");
		await admit();
		expect(second.compaction).toEqual({ instructions: "keep evidence", mode: "soft" });
		expect(first.compaction).toBeUndefined();
		right.type("/tree");
		right.press("enter");
		await admit();
		right.refresh();
		right.press("up");
		right.press("enter");
		await admit();
		right.refresh();
		expect(second.treeJump).toBe("previous");
		expect(first.treeJump).toBeUndefined();
		expect(right.doc.nodes.get(right.doc.focus!)?.p.text).toBe("restored second");
		left.type("/settings");
		left.press("enter");
		await admit();
		left.refresh();
		expect(left.doc.nodes.get(left.doc.focus!)?.p.text).toBe("/settings");
		expect(first.prompts.map(prompt => prompt.text)).toEqual(["ask first"]);
	} finally {
		left.close();
		right.close();
	}
});

test("native Agent pastes a relative image into its prompt before the next key and Enter", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-agent-pane-image-"));
	const imagePath = path.join(cwd, "source.png");
	await Bun.write(imagePath, Buffer.from(PANE_PNG.data, "base64"));
	const agent = workspaceAgent("worker", { cwd });
	const pane = await agent.mount();
	try {
		pane.paste("source.png");
		pane.press("x");
		pane.press("enter");
		await agent.prompted;
		expect(agent.prompts).toEqual([
			{
				text: `<IMG id="1" path="${imagePath}"/> x`,
				options: expect.objectContaining({ images: [expect.objectContaining(PANE_PNG)] }),
			},
		]);
	} finally {
		pane.close();
		await fs.rm(cwd, { recursive: true, force: true });
	}
});

test("the native agent pane keeps its displayed reply nodes when a streamed turn enters history", async () => {
	const agent = workspaceAgent("mixed reply");
	const pane = await agent.mount();
	const replyNodes = () => pane.doc.tree("main").c?.filter(node => node.p?.role === "omp.assistant") ?? [];
	const preview = answer("Before the tool");
	preview.timestamp = 41;
	preview.content.unshift({ type: "thinking", thinking: "Check the tool evidence" });
	preview.content.push(
		{ type: "toolCall", id: "interleaved", name: "read", arguments: { path: "notes.md" } },
		{ type: "text", text: "After the tool" },
	);
	try {
		agent.stream(preview);
		await admit();
		pane.refresh();
		const nodes = replyNodes();
		expect(nodes).toHaveLength(2);
		expect(JSON.stringify(pane.doc.tree(nodes[0]!.id))).toContain("Before the tool");
		expect(JSON.stringify(pane.doc.tree(nodes[1]!.id))).toContain("After the tool");
		const thinking = nodes[0]!.c!.find(node => node.k === "section" && node.p?.role === "omp.thinking")!;
		expect(pane.doc.nodes.get(thinking.id)?.p.collapsed).toBe(true);
		pane.toggle(thinking.id, false);
		expect(pane.doc.nodes.get(thinking.id)?.p.collapsed).toBe(false);

		agent.commit({
			...preview,
			responseId: "final-provider-id",
			content: [...preview.content.slice(0, -1), { type: "text", text: "After the tool, finished" }],
		});
		await admit();
		pane.refresh();
		expect(replyNodes().map(node => node.id)).toEqual(nodes.map(node => node.id));
		expect(pane.doc.nodes.get(thinking.id)?.p.collapsed).toBe(false);
		expect(JSON.stringify(pane.doc.tree(nodes[1]!.id))).toContain("After the tool, finished");
	} finally {
		pane.close();
	}
});

test("rewinding an Agent while its input hook runs restores the submitted draft instead of sending on the new branch", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const agent = workspaceAgent("rewound", {
		onInput: async () => {
			started.resolve();
			await release.promise;
		},
	});
	const pane = await agent.mount();
	try {
		pane.type("earlier request");
		pane.press("enter");
		await started.promise;
		pane.type("/tree");
		pane.press("enter");
		await admit();
		pane.refresh();
		pane.press("up");
		pane.press("enter");
		await admit();
		expect(agent.treeJump).toBe("previous");
		release.resolve();
		await setImmediate();
		pane.refresh();
		expect(agent.deliveries).toEqual([]);
		expect(pane.doc.nodes.get(pane.doc.focus!)?.p.text).toBe("earlier request\n\nrestored rewound");
	} finally {
		release.resolve();
		pane.close();
	}
});

test("editing the Agent compaction barrier returns dependent input rather than silently sending it", async () => {
	const agent = workspaceAgent("withdrawing");
	const idle = Promise.withResolvers<void>();
	agent.holdIdle(idle.promise);
	const pane = await agent.mount();
	try {
		pane.type("->\n1. /compact keep context\n2. after compaction");
		pane.press("enter");
		await setImmediate();
		pane.type("draft");
		pane.act("queue.edit");
		idle.resolve();
		await setImmediate();
		pane.refresh();
		expect(agent.deliveries).toEqual([]);
		expect(pane.doc.nodes.get(pane.doc.focus!)?.p.text).toBe(
			"/queue /compact keep context\n\nafter compaction\n\ndraft",
		);
	} finally {
		idle.resolve();
		pane.close();
	}
});

test("an Agent preserves the message between two queued compactions", async () => {
	const agent = workspaceAgent("ordered compactions");
	const idle = Promise.withResolvers<void>();
	agent.holdIdle(idle.promise);
	const pane = await agent.mount();
	try {
		for (const text of ["/queue /compact alpha", "between", "/queue /compact omega"]) {
			pane.type(text);
			pane.press("enter");
			await admit();
		}
		expect(agent.deliveries).toEqual([]);
		idle.resolve();
		await setImmediate();
		expect(agent.deliveries).toEqual(["/compact alpha", "between", "/compact omega"]);
	} finally {
		idle.resolve();
		pane.close();
	}
});

test("an Agent runs middle and trailing compactions in a numbered list at their own yield points", async () => {
	const agent = workspaceAgent("mixed");
	const idle = Promise.withResolvers<void>();
	agent.holdIdle(idle.promise);
	const pane = await agent.mount();
	try {
		pane.type("->\n1. collect data\n2. /compact keep results\n3. explain data\n4. /compact soft keep explanation");
		pane.press("enter");
		await setImmediate();
		expect(agent.deliveries).toEqual(["collect data"]);
		idle.resolve();
		await setImmediate();
		expect(agent.deliveries).toEqual([
			"collect data",
			"/compact keep results",
			"explain data",
			"/compact keep explanation",
		]);
		expect(agent.compaction?.mode).toBe("soft");
		expect(agent.prompts.map(prompt => prompt.options?.streamingBehavior)).toEqual(["followUp", "followUp"]);
	} finally {
		idle.resolve();
		pane.close();
	}
});

test("a Main command rejects the entire Agent list before the first message runs", async () => {
	const agent = workspaceAgent("restricted");
	const pane = await agent.mount();
	try {
		const text = "->\n1. collect\n2. /compact keep results\n3. /settings";
		pane.type(text);
		pane.press("enter");
		await setImmediate();
		pane.refresh();
		expect(agent.deliveries).toEqual([]);
		expect(pane.doc.nodes.get(pane.doc.focus!)?.p.text).toBe(text);
	} finally {
		pane.close();
	}
});

test("editing a trailing compaction and stopping restores all undelivered Agent input ahead of the draft", async () => {
	const agent = workspaceAgent("stopped");
	const idle = Promise.withResolvers<void>();
	agent.holdIdle(idle.promise);
	const pane = await agent.mount();
	try {
		pane.type("->\n1. /compact alpha\n2. between\n3. /compact omega");
		pane.press("enter");
		await setImmediate();
		pane.type("draft");
		pane.press("alt+up");
		expect(pane.doc.nodes.get(pane.doc.focus!)?.p.text).toBe("=> /compact omega\n\ndraft");
		pane.press("escape");
		idle.resolve();
		await setImmediate();
		pane.refresh();
		expect(agent.deliveries).toEqual([]);
		expect(pane.doc.nodes.get(pane.doc.focus!)?.p.text).toBe(
			"/compact alpha\n\nbetween\n\n=> /compact omega\n\ndraft",
		);
	} finally {
		idle.resolve();
		pane.close();
	}
});

test("a failed Agent compaction returns the failed request and unsent tail but not the admitted prefix", async () => {
	const agent = workspaceAgent("failed");
	const gate = Promise.withResolvers<void>();
	agent.holdCompaction(gate.promise);
	const pane = await agent.mount();
	try {
		pane.type("->\n1. collect\n2. /compact keep results\n3. explain");
		pane.press("enter");
		await setImmediate();
		expect(agent.deliveries).toEqual(["collect", "/compact keep results"]);
		pane.type("draft");
		gate.reject(new Error("compaction failed"));
		await setImmediate();
		pane.refresh();
		expect(agent.deliveries).toEqual(["collect", "/compact keep results"]);
		expect(pane.doc.nodes.get(pane.doc.focus!)?.p.text).toBe("/queue /compact keep results\n\nexplain\n\ndraft");
	} finally {
		gate.resolve();
		pane.close();
	}
});

test("a pane drains held input after compaction and keeps the next row editable during admission", async () => {
	const agent = workspaceAgent("queued compact");
	const gate = Promise.withResolvers<void>();
	const promptGate = Promise.withResolvers<void>();
	agent.holdCompaction(gate.promise);
	agent.holdPrompt(promptGate.promise);
	const pane = await agent.mount();
	try {
		pane.type("/queue /compact keep the conclusion");
		pane.press("enter");
		await agent.compactionStarted;
		expect(agent.compaction?.instructions).toBe("keep the conclusion");
		pane.type("the next request");
		pane.press("enter");
		await admit();
		pane.type("edit this later request");
		pane.press("enter");
		await admit();
		expect(agent.prompts).toEqual([]);
		gate.resolve();
		await agent.prompted;
		expect(agent.prompts.map(prompt => prompt.text)).toEqual(["the next request"]);
		pane.refresh();
		pane.act("queue.edit");
		expect(pane.doc.nodes.get(pane.doc.focus!)?.p.text).toBe("edit this later request");
		promptGate.resolve();
		await admit();
		expect(agent.prompts.map(prompt => prompt.text)).toEqual(["the next request"]);
	} finally {
		gate.resolve();
		promptGate.resolve();
		pane.close();
	}
});

test("Shift+Tab leaves the Agent pane's effort unchanged", async () => {
	const settings = Settings.isolated({});
	const auth = createInMemoryAuthStorage();
	const agent = new Agent({ initialState: { model: getBundledModel("openai", "gpt-5")! } });
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: new ModelRegistry(auth, undefined, { ignoreLocalModelConfig: true }),
	});
	const registry = new AgentRegistry();
	registry.register({ id: "effort", displayName: "effort", kind: "sub", status: "idle", session });
	try {
		const pane = await display(nativeSupports =>
			mountAgentWorkspacePane({
				agentId: "effort",
				close: () => {},
				rows: () => 32,
				columns: () => 80,
				nativeSupports,
				registry,
				lifecycle: { ensureLive: async () => session },
				settings,
				draft: new AgentPaneDraft(),
				isCurrent: () => true,
				knownCommand: () => false,
			}),
		);
		try {
			session.setThinkingLevel(Effort.High);
			pane.press("shift+tab");
			expect(session.thinkingLevel).toBe(Effort.High);
		} finally {
			pane.close();
		}
	} finally {
		await session.dispose();
		auth.close();
	}
});

test("native agent pane scrolls its empty transcript and edits rather than sending on Ctrl+Enter", async () => {
	const agent = workspaceAgent("native keys");
	const pane = await agent.mount();
	try {
		pane.press("pageUp");
		pane.press("end");
		pane.press("shift+up");
		expect(pane.doc.scrolls.map(([, by]) => by)).toEqual(["page-up", "end", ...Array<string>(5).fill("line-up")]);
		pane.type("multiline");
		pane.press("ctrl+enter");
		await admit();
		expect(agent.prompts).toEqual([]);
		expect(pane.doc.nodes.get(pane.doc.focus!)?.p.text).toBe("multiline\n");
	} finally {
		pane.close();
	}
	const unsupported = await workspaceAgent("no scroll", { nativeScroll: false }).mount();
	try {
		unsupported.press("pageUp");
		expect(unsupported.doc.scrolls).toEqual([]);
		expect(JSON.stringify(unsupported.doc.shape("dock"))).toContain("does not support keyboard transcript scrolling");
	} finally {
		unsupported.close();
	}
});

test("agent transcript controls copy and retry only that pane, beside its own model and extension status", async () => {
	const first = workspaceAgent("CopyAgent", { assistant: answer("partial agent answer", "fixture failure") });
	cfgStatusLinePreset.set(first.settings, "custom");
	cfgStatusLineLeftSegments.set(first.settings, ["model"]);
	cfgStatusLineRightSegments.set(first.settings, ["context_pct"]);
	cfgStatusLineSegmentOptions.set(first.settings, { model: { showThinkingLevel: true } });
	cfgStatusLineCompactThinkingLevel.set(first.settings, false);
	const second = workspaceAgent("OtherAgent");
	second.setStatus("hook", "other agent hook");
	const left = await first.mount();
	const right = await second.mount();
	try {
		left.act("copy-message");
		left.act("copy-answer");
		left.act("retry");
		await admit();
		expect(first.copied).toEqual(["transcript for CopyAgent", "partial agent answer"]);
		expect(first.retries).toBe(1);
		expect(second.copied).toEqual([]);
		expect(second.retries).toBe(0);
		expect(JSON.stringify(left.doc.shape("main"))).not.toContain("switch-model");

		first.setStatus("hook", "copy agent hook");
		left.refresh();
		const status = JSON.stringify(left.doc.shape("dock"));
		expect(status).toContain("model-CopyAgent");
		expect(status).toContain("high");
		expect(status).toContain("25%");
		expect(status).toContain("copy agent hook");
		expect(status).not.toContain("other agent hook");

		cfgStatusLineRightSegments.set(first.settings, []);
		await Promise.resolve();
		left.refresh();
		const updated = JSON.stringify(left.doc.shape("dock"));
		expect(updated).toContain("model-CopyAgent");
		expect(updated).not.toContain("25.0%");
	} finally {
		left.close();
		right.close();
	}
});

test("a live worktree and a parked journal resolve the same relative reply link from different roots", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-agent-links-"));
	const liveCwd = path.join(dir, "live");
	const parkedCwd = path.join(dir, "parked");
	const parkedFile = path.join(dir, "history.jsonl");
	const report = answer("Here is [the report](notes.md#L3).");
	await Bun.write(path.join(liveCwd, "notes.md"), "live report");
	await Bun.write(path.join(liveCwd, "agent-pane-cwd-only.md"), "only in the live agent's cwd");
	await Bun.write(path.join(parkedCwd, "notes.md"), "parked report");
	await Bun.write(
		parkedFile,
		`${[
			{ type: "session", id: "parked", cwd: parkedCwd, timestamp: "2026-11-26T00:00:00Z" },
			{ type: "message", id: "reply", parentId: null, timestamp: "2026-11-26T00:00:01Z", message: report },
		]
			.map(entry => JSON.stringify(entry))
			.join("\n")}\n`,
	);
	const live = await workspaceAgent("live", { cwd: liveCwd, assistant: report }).mount();
	const parked = await workspaceAgent("parked", { parkedFile }).mount();
	const livePath = `${pathToFileURL(path.join(liveCwd, "notes.md")).pathname}#L3`;
	const parkedPath = `${pathToFileURL(path.join(parkedCwd, "notes.md")).pathname}#L3`;
	const suggestion = (pane: typeof live, label: string) =>
		[...pane.doc.nodes.values()].some(node => {
			if (node.k !== "item") return false;
			const text = node.p.label as TspText | undefined;
			return (typeof text === "string" ? text : text?.map(span => span.t).join(""))?.includes(label);
		});
	try {
		await waitFor(() => {
			live.refresh();
			parked.refresh();
			return (
				JSON.stringify(live.doc.shape("main")).includes(livePath) &&
				JSON.stringify(parked.doc.shape("main")).includes(parkedPath)
			);
		}, "resolved reply links did not reach their own agent panes");
		expect(JSON.stringify(live.doc.shape("main"))).not.toContain(parkedPath);
		expect(JSON.stringify(parked.doc.shape("main"))).not.toContain(livePath);
		expect(JSON.stringify(parked.doc.shape("dock"))).toContain("no live session");
		expect(parked.doc.nodes.get(parked.doc.focus!)?.p.placeholder).toBe("Message parked");

		parked.type("/tr");
		await waitFor(() => {
			parked.refresh();
			return suggestion(parked, "tree");
		}, "parked pane command completion did not offer /tree");
		parked.press("tab");
		expect(parked.doc.nodes.get(parked.doc.focus!)?.p.text).toBe("/tree ");

		live.type("@agent-pane-cwd");
		await waitFor(() => {
			live.refresh();
			return suggestion(live, "agent-pane-cwd-only.md");
		}, "pane file completion did not find the file in its own worktree");
		live.press("tab");
		expect(live.doc.nodes.get(live.doc.focus!)?.p.text).toContain("agent-pane-cwd-only.md");
	} finally {
		live.close();
		parked.close();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("native queue Edit and dequeue restore pending input, while Escape restores claimed steering", async () => {
	const agent = workspaceAgent("queue ownership");
	const idle = Promise.withResolvers<void>();
	agent.holdIdle(idle.promise);
	agent.claimed.push("claimed steering");
	agent.steering.push("first pending", "selected pending", "newest pending");
	agent.followUp.push("older follow-up");
	const pane = await agent.mount();
	try {
		pane.type("/queue /compact keep the evidence");
		pane.press("enter");
		await admit();
		pane.type("held for compaction");
		pane.press("ctrl+q");
		await admit();
		pane.refresh();
		const dockText = JSON.stringify(pane.doc.shape("dock"));
		for (const text of [
			"claimed steering",
			"first pending",
			"selected pending",
			"newest pending",
			"older follow-up",
			"/compact keep the evidence",
			"held for compaction",
		]) {
			expect(dockText).toContain(text);
		}

		pane.act("queue.edit", 1);
		expect(pane.doc.nodes.get(pane.doc.focus!)?.p.text).toBe("selected pending");
		expect(agent.steering).toEqual(["first pending", "newest pending"]);
		pane.press("alt+up");
		expect(pane.doc.nodes.get(pane.doc.focus!)?.p.text).toBe("newest pending\n\nselected pending");
		pane.press("alt+up");
		expect(agent.steering).toEqual([]);
		pane.press("alt+up");
		expect(pane.doc.nodes.get(pane.doc.focus!)?.p.text).toBe(
			"=> held for compaction\n\nfirst pending\n\nnewest pending\n\nselected pending",
		);
		pane.press("alt+up");
		expect(pane.doc.nodes.get(pane.doc.focus!)?.p.text).toBe(
			"/queue /compact keep the evidence\n\n=> held for compaction\n\nfirst pending\n\nnewest pending\n\nselected pending",
		);
		expect(agent.claimed).toEqual(["claimed steering"]);
		expect(agent.followUp).toEqual(["older follow-up"]);
		expect(agent.compaction).toBeUndefined();

		pane.press("escape");
		await admit();
		pane.refresh();
		expect(pane.doc.nodes.get(pane.doc.focus!)?.p.text).toStartWith("claimed steering\n\nolder follow-up");
		expect(JSON.stringify(pane.doc.shape("dock"))).not.toContain('"role":"omp.queue"');
	} finally {
		idle.resolve();
		pane.close();
	}
});

test("a queued chip selects the second of identical texts and rejects a stale identity", async () => {
	const agent = new Agent({ initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")! } });
	const auth = createInMemoryAuthStorage();
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated({}),
		modelRegistry: new ModelRegistry(auth, undefined, { ignoreLocalModelConfig: true }),
	});
	const secondImage: ImageContent = {
		...PANE_PNG,
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=",
	};
	const first: AgentMessage = {
		role: "user",
		content: [{ type: "text", text: "same caption" }, PANE_PNG],
		timestamp: 1,
	};
	const second: AgentMessage = {
		role: "user",
		content: [{ type: "text", text: "same caption" }, secondImage],
		timestamp: 2,
	};
	const companion: AgentMessage = {
		role: "custom",
		attribution: "user",
		customType: "image-attachment",
		content: "second source",
		display: false,
		timestamp: 2,
	};
	try {
		agent.replaceQueue("followUp", [first, companion, second]);
		const [firstId, secondId] = session.getQueuedMessageEditIds().followUp;
		expect(session.getQueuedMessages().followUp).toEqual(["same caption", "same caption"]);
		expect(session.takeQueuedMessageAt("followUp", 1, "same caption", firstId)).toBeUndefined();
		expect(session.takeQueuedMessageAt("followUp", 1, "same caption", secondId)?.images).toEqual([secondImage]);
		expect(agent.peekFollowUpQueue()).toEqual([first]);
		expect(session.takeQueuedMessageAt("followUp", 0, "same caption", secondId)).toBeUndefined();
		expect(session.takeQueuedMessageAt("followUp", 0, "same caption", firstId)?.images).toEqual([PANE_PNG]);
	} finally {
		await session.dispose();
		auth.close();
	}
});

test("native agent overflow swaps and refills without displacing pinned, edited or focused panes", async () => {
	const clock = new ManualClock();
	const panes = new Map<string, { view: NativeWorkspaceView; close: () => void }>();
	const running = new Set<string>();
	const drafts = new Set<string>();
	let focused = "main";
	let capacity = 4;
	const policy = new NativeAgentPanes({
		clock,
		workspace: {
			get agentCapacity() {
				return capacity;
			},
			async open(key, _title, create, close, preserveFocus) {
				let pane = panes.get(key);
				if (!pane) {
					const driver = new FakeTern();
					const surface = create(
						() => {
							panes.delete(key);
						},
						() => false,
						driver,
					);
					pane = { view: { ...surface, driver, dispatch() {}, redescribe() {} }, close };
					panes.set(key, pane);
				}
				if (!preserveFocus) focused = key;
				return pane.view;
			},
			get(key) {
				return panes.get(key)?.view;
			},
			async isFocused(key) {
				return key === focused;
			},
			close(key) {
				const pane = panes.get(key);
				if (!pane) return;
				panes.delete(key);
				pane.view.surface.dispose();
				pane.close();
			},
		},
		create(id) {
			return { surface: createSurface(() => ({})), protectedFromAutoClose: () => drafts.has(id) };
		},
		isRunning: id => running.has(id),
		error: error => {
			throw error;
		},
	});
	const status = (id: string, active: boolean) => {
		if (active) running.add(id);
		else running.delete(id);
		const ref = { id, kind: "sub", status: active ? "running" : "idle" } as AgentRef;
		policy.handle({ type: "status_changed", ref });
	};
	try {
		for (const id of ["quiet", "pinned", "draft", "focused", "waiting", "next"]) status(id, true);
		await admit();
		expect(focused).toBe("main");
		expect([...panes.keys()]).toEqual(["agent:quiet", "agent:pinned", "agent:draft", "agent:focused"]);
		await policy.open("pinned");
		expect(focused).toBe("agent:pinned");
		drafts.add("draft");
		focused = "agent:focused";
		expect(await policy.open("waiting", false)).toBe(true);
		expect(focused).toBe("agent:waiting");
		expect([...panes.keys()]).toEqual(["agent:pinned", "agent:draft", "agent:focused", "agent:waiting"]);

		focused = "agent:focused";
		capacity = 3;
		await policy.resize();
		expect(await policy.open("next", false)).toBe(false);
		expect([...panes.keys()]).toEqual(["agent:pinned", "agent:draft", "agent:focused"]);
		capacity = 4;
		await policy.resize();
		expect(panes.has("agent:quiet")).toBe(true);
		status("quiet", false);
		await admit();
		clock.advance(3000);
		await admit();
		expect(panes.has("agent:waiting")).toBe(true);
		expect(focused).toBe("agent:focused");
		for (const id of running) status(id, false);
		await admit();
		clock.advance(3000);
		await admit();
		expect([...panes.keys()]).toEqual(["agent:pinned", "agent:draft", "agent:focused"]);
	} finally {
		policy.reset();
	}
});

test("fullscreen transcript keys scroll the focused agent pane without moving Main", async () => {
	initTheme();
	const term = createModeTerminal();
	const agent = workspaceAgent("worker");
	for (let i = 0; i < 30; i++) {
		agent.messages.push({ role: "user", content: `worker prompt ${i}`, timestamp: i + 1 });
	}
	const { shell } = term.frame;
	term.frame.screen.set("fullscreen");
	for (let i = 0; i < 40; i++) shell.transcript.append(() => jsx("text", { text: `Main line ${i}` }));
	await term.start();
	try {
		const workspace = shell.host!.ansiWorkspace!;
		expect(
			workspace.open("worker", (close, rows, columns) => agent.mountSurface(close, rows, columns, workspace)),
		).toBe(true);
		await term.waitFor(rows => rows.some(row => row.includes("worker prompt 29")));
		const mainTailRow = term.screen().findIndex(row => row.includes("Main line 39"));
		expect(mainTailRow).toBeGreaterThanOrEqual(0);

		term.press("ctrl+home");
		await term.waitFor(rows => rows.some(row => row.includes("transcript for worker")));
		expect(term.screen().findIndex(row => row.includes("Main line 39"))).toBe(mainTailRow);

		term.press("alt+/");
		term.type("worker prompt 28");
		await term.waitFor(
			rows => rows.some(row => row.includes("worker prompt 28")) && rows.some(row => row.includes("1/1")),
		);
		expect(term.screen().findIndex(row => row.includes("Main line 39"))).toBe(mainTailRow);
	} finally {
		await shell.stop();
		term.dispose();
	}
});

test("fullscreen Ctrl+O expands only the current visible replay card", async () => {
	initTheme();
	const term = createModeTerminal();
	const agent = workspaceAgent("worker");
	agent.messages.push({
		role: "user",
		content: "# Earlier replay\n\nEarlier replay detail",
		synthetic: true,
		timestamp: 1,
	});
	for (let i = 0; i < 30; i++) {
		agent.messages.push({ role: "user", content: `worker prompt ${i}`, timestamp: i + 2 });
	}
	agent.messages.push(
		{ role: "user", content: "# Previous replay\n\nPrevious replay detail", synthetic: true, timestamp: 32 },
		{ role: "user", content: "# Latest replay\n\nLatest replay detail", synthetic: true, timestamp: 33 },
	);
	const { shell } = term.frame;
	term.frame.screen.set("fullscreen");
	await term.start();
	try {
		const workspace = shell.host!.ansiWorkspace!;
		expect(
			workspace.open("worker", (close, rows, columns) => agent.mountSurface(close, rows, columns, workspace)),
		).toBe(true);
		await term.waitFor(rows => rows.some(row => row.includes("Latest replay")));
		expect(term.screen().some(row => row.includes("Previous replay"))).toBe(true);
		expect(term.screen().some(row => row.includes("Earlier replay"))).toBe(false);

		term.press("ctrl+o");
		await term.waitFor(rows => rows.some(row => row.includes("Latest replay detail")));
		expect(term.screen().some(row => row.includes("Previous replay detail"))).toBe(false);

		term.press("ctrl+home");
		await term.waitFor(rows => rows.some(row => row.includes("Earlier replay")));
		expect(term.screen().some(row => row.includes("Earlier replay detail"))).toBe(false);
		term.press("ctrl+o");
		await term.waitFor(rows => rows.some(row => row.includes("Earlier replay detail")));

		term.press("ctrl+end");
		await term.waitFor(rows => rows.some(row => row.includes("Latest replay")));
		expect(term.screen().some(row => row.includes("Latest replay detail"))).toBe(false);
	} finally {
		await shell.stop();
		term.dispose();
	}
});

test("ANSI background panes gray while closing, and focusing one restores its live colors", async () => {
	const clock = new ManualClock();
	const surface = createSurface(() => ({}));
	const memory = memoryTerminal({ columns: 120, rows: 12 });
	const theme = loadThemeSync("dark", { depth: "truecolor" });
	const host = await startHost({
		surface,
		driver: memory.options,
		theme: () => theme,
		native: false,
		screen: () => "fullscreen",
	});
	const workspace = host.ansiWorkspace!;
	const running = new Set<string>();
	const policy = new NativeAgentPanes({
		clock,
		workspace,
		create: id => ({
			surface: createSurface(() => ({ main: jsx("text", { text: `transcript for ${id}`, tone: "success" }) })),
			protectedFromAutoClose: () => false,
		}),
		isRunning: id => running.has(id),
		error: error => {
			throw error;
		},
	});
	const status = (id: string, active: boolean) => {
		if (active) running.add(id);
		else running.delete(id);
		const ref = { id, kind: "sub", status: active ? "running" : "idle" } as AgentRef;
		policy.handle({ type: "status_changed", ref });
	};
	const nextFrame = (change: () => void) => {
		const { promise, resolve } = Promise.withResolvers<PresentedFrame>();
		const off = host.onFrame(frame => {
			off();
			resolve(frame);
		});
		change();
		return promise;
	};
	const transcriptRow = (frame: PresentedFrame) => {
		const label = "transcript for used";
		for (const row of frame.viewport) {
			const text = Bun.stripANSI(row);
			const at = text.indexOf(label);
			if (at === -1) continue;
			const start = Bun.stringWidth(text.slice(0, at));
			return sliceColumns(row, start, start + label.length);
		}
		return "";
	};
	const foreground = (row: string) => {
		const style = new SgrState();
		for (const token of tokens(row)) {
			if (!token.escape) break;
			style.feed(token.text);
		}
		return style.foreground;
	};
	try {
		const active = await nextFrame(() => {
			status("used", true);
			status("unattended", true);
			status("replacement", true);
		});
		expect(Bun.stripANSI(active.viewport.join("\n"))).not.toContain("transcript for replacement");
		const original = transcriptRow(active);
		expect(Bun.stripANSI(original)).toContain("transcript for used");
		const fading = await nextFrame(() => {
			status("used", false);
			status("unattended", false);
			clock.advance(1800);
		});
		expect(Bun.stripANSI(transcriptRow(fading))).toBe(Bun.stripANSI(original));
		expect(foreground(transcriptRow(fading))).not.toEqual(foreground(original));
		const focused = await nextFrame(() => {
			expect(workspace.focus("agent:used")).toBe(true);
			clock.advance(100);
		});
		expect(foreground(transcriptRow(focused))).toEqual(foreground(original));
		const remaining = await nextFrame(() => clock.advance(3100));
		const transcript = Bun.stripANSI(remaining.viewport.join("\n"));
		expect(transcript).toContain("transcript for used");
		expect(transcript).not.toContain("transcript for unattended");
		expect(transcript).toContain("transcript for replacement");
		expect(workspace.active()).toBe("agent:used");

		status("growth", true);
		expect(workspace.focus("agent:growth")).toBe(false);
		const expanded = await nextFrame(() => {
			memory.resize(225, 12);
			policy.refill();
		});
		expect(Bun.stripANSI(expanded.viewport.join("\n"))).toContain("transcript for growth");
	} finally {
		policy.reset();
		await host.stop();
		surface.dispose();
	}
});

test.each([
	["resize", ["first", "second"]],
	["redock", ["first"]],
] as const)("ANSI %s preserves the automatic panes the user operated", async (action, keep) => {
	const clock = new ManualClock();
	const surface = createSurface(() => ({}));
	const memory = memoryTerminal({ columns: 200, rows: 25, env: { TERM_PROGRAM: "vscode" } });
	const theme = loadThemeSync("dark", { depth: "truecolor" });
	const host = await startHost({
		surface,
		driver: memory.options,
		theme: () => theme,
		native: false,
		screen: () => "fullscreen",
	});
	host.setMouse("drag");
	const workspace = host.ansiWorkspace!;
	const ids = action === "resize" ? (["first", "second"] as const) : (["first", "second", "third"] as const);
	const running = new Set<string>(ids);
	const policy = new NativeAgentPanes({
		clock,
		workspace,
		create: id => ({
			surface: createSurface(() => ({ main: jsx("text", { text: `body for ${id}` }) })),
			protectedFromAutoClose: () => false,
		}),
		isRunning: id => running.has(id),
		error: error => {
			throw error;
		},
	});
	const status = (id: string, state: "running" | "idle") =>
		policy.handle({ type: "status_changed", ref: { id, kind: "sub", status: state } as AgentRef });
	const nextFrame = (change: () => void) => {
		const { promise, resolve } = Promise.withResolvers<PresentedFrame>();
		const off = host.onFrame(frame => {
			off();
			resolve(frame);
		});
		change();
		return promise;
	};
	try {
		const visible = await nextFrame(() => {
			for (const id of ids) status(id, "running");
		});
		const rows = visible.viewport.map(row => Bun.stripANSI(row));
		for (const id of ids) expect(rows.join("\n")).toContain(`body for ${id}`);
		await nextFrame(() => {
			const drag = (x: number, y: number, toX: number, toY: number) =>
				memory.feed(`\x1b[<0;${x};${y}M\x1b[<32;${toX};${toY}M\x1b[<0;${toX};${toY}m`);
			const header = rows[0]!;
			if (action === "resize") {
				const sash = header.lastIndexOf("┃") + 1;
				const row = Math.floor(rows.length / 2);
				drag(sash, row, sash - 3, row);
			} else {
				const source = header.indexOf("first") + 1;
				const target = Math.floor(header.indexOf("┃") / 2);
				drag(source, 1, target, rows.length);
			}
		});
		if (action === "resize") {
			running.add("waiting");
			status("waiting", "running");
			expect(workspace.focus("agent:waiting")).toBe(false);
		}
		expect(workspace.focus("main")).toBe(true);
		running.clear();
		for (const id of ids) status(id, "idle");
		clock.advance(3100);
		expect(ids.filter(id => workspace.focus(`agent:${id}`))).toEqual([...keep]);
	} finally {
		policy.reset();
		await host.stop();
		surface.dispose();
	}
});
