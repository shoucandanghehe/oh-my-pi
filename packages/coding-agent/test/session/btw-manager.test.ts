import { expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { extractMessages } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { BtwManager } from "@oh-my-pi/pi-coding-agent/session/btw-manager";
import { BtwSessionStore } from "@oh-my-pi/pi-coding-agent/session/btw-session-store";
import { projectBtwMessages } from "@oh-my-pi/pi-coding-agent/session/ephemeral-conversation";
import {
	AGENTS_PAUSED_CUSTOM_TYPE,
	readAgentsPaused,
	SESSION_EXIT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";

function userText(message: Message): string | undefined {
	if (message.role !== "user") return undefined;
	return typeof message.content === "string"
		? message.content
		: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
}

it("reopens two independent child journals with their own drafts, frozen snapshots, and provider lineages", async () => {
	using temp = TempDir.createSync("@pi-btw-manager-");
	const cwd = temp.path();
	const auth = createInMemoryAuthStorage();
	const registry = new ModelRegistry(auth, path.join(cwd, "models.yml"));
	auth.keys.setRuntime("anthropic", "test-key");
	const mock = createMockModel({ handler: context => ({ content: [`reply:${userText(context.messages.at(-1)!)}`] }) });
	const waitStarted = Promise.withResolvers<void>();
	const releaseWait = Promise.withResolvers<void>();
	const readyResult = Promise.withResolvers<void>();
	const mainModel = createMockModel({
		responses: [
			{
				content: [
					{ type: "toolCall", id: "ready", name: "ready_check", arguments: {} },
					{ type: "toolCall", id: "wait", name: "wait_for_release", arguments: {} },
				],
			},
			{ content: ["Main response"] },
			{ content: ["Main second response"] },
		],
	});
	const model = registry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected test model");
	const main = new AgentSession({
		agent: new Agent({
			initialState: {
				model,
				systemPrompt: ["Main instructions"],
				tools: [
					{
						name: "ready_check",
						label: "Ready check",
						description: "Return a completed result",
						parameters: type({}),
						execute: async () => ({ content: [{ type: "text", text: "Ready result" }] }),
					},
					{
						name: "wait_for_release",
						label: "Wait for release",
						description: "Wait until the fixture releases the tool",
						parameters: type({}),
						execute: async () => {
							waitStarted.resolve();
							await releaseWait.promise;
							return { content: [{ type: "text", text: "Wait result" }] };
						},
					},
				],
			},
			streamFn: mainModel.stream,
			promptCacheKey: "main-cache",
		}),
		sessionManager: SessionManager.inMemory(cwd),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"title.generator": "tiny",
			"tools.approvalMode": "yolo",
		}),
		modelRegistry: registry,
		sideStreamFn: mock.stream,
	});
	const modelRef = { provider: model.provider, id: model.id };
	let keySequence = 0;
	let manager: BtwManager | undefined;
	let mainTurn: Promise<boolean> | undefined;
	async function openWorkspace(): Promise<BtwManager> {
		const store = await BtwSessionStore.open(cwd, cwd);
		return new BtwManager({
			restoredThreads: store.getRecords(),
			appendEvent: event => store.appendEvent(event),
			flushEvents: () => store.flush(),
			closeEvents: () => store.close(),
			removeSession: key => store.removeSession(key),
			createConversation: (_ref, checkpoint, options) =>
				main.createEphemeralConversation("Side topic", checkpoint, model, options),
			createSideOptions: key => ({
				sessionManager: store.getSessionManager(key),
				onSessionClosed: closed => store.adoptClosedSession(key, closed),
			}),
			nextKey: () => `topic-${++keySequence}`,
			now: () => keySequence,
		});
	}
	try {
		manager = await openWorkspace();
		const first = manager.createChild("", "draft-anchor", modelRef);
		manager.setDraft(first, "first question");
		await manager.session(first);
		await manager.dispose();
		manager = await openWorkspace();
		expect(manager.thread(first)?.draft).toBe("first question");
		main.setThinkingLevel(ThinkingLevel.High);
		const draftSession = await manager.session(first);
		const generatedTitle = "Review the frozen context";
		const generateTitle = vi.spyOn(draftSession, "generateTitle").mockResolvedValue(generatedTitle);
		const named = Promise.withResolvers<void>();
		const detachName = draftSession.sessionManager.onSessionNameChanged(named.resolve);
		const detachReady = main.subscribe(event => {
			if (
				event.type === "message_end" &&
				event.message.role === "toolResult" &&
				event.message.toolCallId === "ready"
			)
				readyResult.resolve();
		});
		mainTurn = main.prompt("Main snapshot one");
		await Promise.race([
			Promise.all([waitStarted.promise, readyResult.promise]),
			mainTurn.then(() => {
				throw new Error("Main finished without reaching the waiting tool");
			}),
		]);
		detachReady();
		await main.settleInFlightMessagePersistence();
		const firstAnchor = main.sessionManager
			.getBranch()
			.find(entry => entry.type === "message" && entry.message.role === "user")?.id;
		await manager.prompt(first, "first question");
		await named.promise;
		detachName();
		expect(generateTitle).toHaveBeenCalledWith("first question");
		generateTitle.mockRestore();
		releaseWait.resolve();
		await mainTurn;
		await main.prompt("Main snapshot two");
		const second = manager.createChild("another question", "main-anchor-2", modelRef, { title: "Second" });
		const mainMessages = structuredClone(main.messages);
		await manager.prompt(second, "another question");
		manager.setDraft(first, "draft for first");
		manager.setDraft(second, "draft for second");
		manager.markRead(first);
		await manager.dispose();
		main.setThinkingLevel(ThinkingLevel.Low);
		manager = await openWorkspace();
		expect(manager.children.map(thread => [thread.title, thread.draft, thread.unread])).toEqual([
			[generatedTitle, "draft for first", 0],
			["Second", "draft for second", 1],
		]);
		expect(manager.thread(first)?.anchorLeafId).toBe(firstAnchor);
		const child = await manager.session(first);
		expect(child).not.toBe(main);
		await manager.prompt(first, "follow-up question");
		expect(
			extractMessages(child.sessionManager.getEntries())
				.filter(message => message.role === "user")
				.map(message => message.content),
		).toEqual(["first question", "follow-up question"]);
		expect(manager.thread(first)?.turns.map(turn => turn.replyText)).toEqual([
			"reply:first question",
			"reply:follow-up question",
		]);
		expect(manager.thread(second)?.draft).toBe("draft for second");
		expect(
			projectBtwMessages(child.sessionManager, child)
				.filter(message => message.role === "user")
				.map(userText),
		).toEqual(["first question", "follow-up question"]);
		expect(structuredClone(main.messages)).toEqual(mainMessages);
		const [call1, call2, followUp] = mock.calls;
		expect(followUp?.options?.reasoning).toBe(ThinkingLevel.High);
		expect(call1?.options?.sessionId).not.toBe(call2?.options?.sessionId);
		expect(followUp?.options?.sessionId).toBe(call1?.options?.sessionId);
		expect(followUp?.options?.parentSessionId).toBe(main.sessionId);
		expect(followUp?.options?.promptCacheKey).toBe("main-cache");
		expect(call1?.context.messages.flatMap(message => userText(message) ?? [])).toEqual([
			"Main snapshot one",
			"first question",
		]);
		expect(
			call1?.context.messages.some(message => message.role === "assistant" || message.role === "toolResult"),
		).toBe(false);
		expect(
			call2?.context.messages.filter(message => message.role === "toolResult").map(message => message.toolCallId),
		).toEqual(["ready", "wait"]);
		const secondSnapshot = call2?.context.messages.flatMap(message =>
			message.role === "assistant"
				? message.content.flatMap(block => (block.type === "text" ? [block.text] : []))
				: [],
		);
		expect(secondSnapshot).toContain("Main response");
		expect(secondSnapshot).not.toContain("Main second response");
		expect(followUp?.context.messages.some(message => message.role === "toolResult")).toBe(false);
		const followUpUsers = followUp?.context.messages.flatMap(message => userText(message) ?? []);
		expect(followUpUsers).toContain("Main snapshot one");
		expect(followUpUsers).not.toContain("Main snapshot two");
		expect(followUpUsers).not.toContain("another question");
		const latestInput = main.sessionManager
			.getBranch()
			.findLast(entry => entry.type === "message" && entry.message.role === "user");
		if (!latestInput) throw new Error("Expected Main's latest input in the journal");
		await main.navigateTree(latestInput.id);
		const rewound = manager.createChild("question after rewind", main.sessionManager.getLeafId(), modelRef);
		await manager.prompt(rewound, "question after rewind");
		expect(mock.calls.at(-1)?.context.messages.flatMap(message => userText(message) ?? [])).toEqual([
			"Main snapshot one",
			"question after rewind",
		]);
		await manager.remove(rewound, "deleted");
		await manager.remove(second, "deleted");
		const empty = manager.createChild("", "main-anchor-2", modelRef);
		const imageOnly = manager.createChild("", "main-anchor-2", modelRef);
		const image = { type: "image", mimeType: "image/png", data: "eA==" } as const;
		manager.setDraft(imageOnly, "", [image]);
		const linkOnly = manager.createChild("", "main-anchor-2", modelRef);
		manager.setDraft(linkOnly, "", [], ["screenshot.png"]);
		const cancelled = manager.createChild("", "main-anchor-2", modelRef);
		const prompt = manager.prompt(cancelled, "cancel before admission");
		const abort = manager.abort(cancelled);
		await expect(prompt).rejects.toThrow();
		await abort;
		expect(manager.thread(cancelled)?.turns).toHaveLength(0);
		const stale = manager.createChild("Previously cancelled", null, modelRef);
		const parked = manager.createChild("Stopped after restart", null, modelRef);
		for (const key of [stale, parked]) {
			const journal = manager.thread(key)!.conversation.sessionManager;
			journal.appendCustomEntry("btw:thread", { version: 1, key, op: "request", input: "Unsent BTW request" });
			journal.appendCustomEntry(AGENTS_PAUSED_CUSTOM_TYPE, {
				pausedAt: new Date().toISOString(),
				agentIds: ["Main"],
				pendingPrompt: { text: "Unsent BTW request", attribution: "user" },
			});
		}
		manager.thread(stale)!.conversation.sessionManager.appendCustomEntry("btw:thread", {
			version: 1,
			key: stale,
			op: "terminal",
			error: USER_INTERRUPT_LABEL,
		});
		const beforeContinue = mock.calls.length;
		await manager.dispose();
		manager = await openWorkspace();
		expect(manager.thread(stale)?.error).toBe(USER_INTERRUPT_LABEL);
		const parkedJournal = manager.thread(parked)!.conversation.sessionManager;
		const paused = readAgentsPaused(parkedJournal.getBranchView())!;
		const appended = Promise.withResolvers<void>();
		const admission = parkedJournal.appendEntriesAtomically(() => {
			parkedJournal.appendMessage({ role: "user", content: "Unsent BTW request", timestamp: Date.now() });
			parkedJournal.appendCustomEntry(AGENTS_PAUSED_CUSTOM_TYPE, {
				pausedAt: paused.pausedAt,
				agentIds: paused.agentIds,
			});
			appended.resolve();
		});
		await Promise.race([appended.promise, admission]);
		await Promise.all([admission, manager.abort(parked)]);
		expect(await manager.continuePaused()).toEqual({ continued: 0, skipped: [], complete: true });
		expect(mock.calls).toHaveLength(beforeContinue);
		await manager.dispose();
		manager = await openWorkspace();
		expect(await manager.continuePaused()).toEqual({ continued: 0, skipped: [], complete: true });
		expect(mock.calls).toHaveLength(beforeContinue);
		expect(manager.thread(parked)?.error).toBe(USER_INTERRUPT_LABEL);
		await manager.remove(stale, "deleted");
		await manager.remove(parked, "deleted");
		expect(manager.thread(cancelled)?.phase).toBe("ready");
		await manager.removeEmptyThreads(() => false);
		expect(manager.thread(empty)).toBeUndefined();
		await manager.dispose();
		manager = undefined;
		const persisted = await BtwSessionStore.readRecords(cwd, cwd);
		expect(persisted.map(thread => thread.key)).toEqual([first, imageOnly, linkOnly, cancelled]);
		expect(persisted.find(thread => thread.key === imageOnly)?.draftImages).toEqual([image]);
		expect(persisted.find(thread => thread.key === linkOnly)?.draftImageLinks).toEqual(["screenshot.png"]);
	} finally {
		releaseWait.resolve();
		await mainTurn?.catch(() => {});
		await manager?.dispose();
		await main.dispose();
		auth.close();
	}
});

it("opens a complete BTW continuation, leaves divergent drafts intact, and deletes a continued topic without reviving it", async () => {
	using temp = TempDir.createSync("@pi-btw-continuation-");
	const cwd = temp.path();
	const store = await BtwSessionStore.open(cwd, cwd);
	const directory = temp.join("btw-history", "threads");
	const model = { provider: "anthropic", id: "claude-sonnet-4-5" };
	const originalFile = store.getSessionManager("follow").getSessionFile()!;
	const middleFile = path.join(directory, "000-middle.jsonl");
	const conflictFiles: string[] = [];
	try {
		for (const key of ["follow", "diverged", "other"]) {
			store.appendEvent({ version: 1, key, op: "create", title: key, createdAt: 1, anchorLeafId: null, model });
			store.appendEvent({ version: 1, key, op: "draft", text: "common draft" });
		}
		await store.flush();
		for (const key of ["follow", "diverged"]) {
			let parent = store.getSessionManager(key);
			for (const [filename, draft] of key === "follow"
				? [
						[middleFile, "intermediate draft"],
						[path.join(directory, "999-latest.jsonl"), "continued draft"],
					]
				: [[path.join(directory, "diverged-copy.jsonl"), "continued draft"]]) {
				const header = parent.getHeader()!;
				const copyId = SessionManager.inMemory(cwd).getSessionId();
				await Bun.write(
					filename,
					[
						JSON.stringify({ ...header, id: copyId, continuationOf: header.id }),
						...parent.getEntries().map(entry => JSON.stringify(entry)),
						"",
					].join("\n"),
				);
				const writer = await SessionManager.open(filename, directory, undefined, { suppressBreadcrumb: true });
				try {
					writer.appendCustomEntry("btw:thread", { version: 1, key, op: "draft", text: draft });
					await writer.flush();
				} finally {
					await writer.close();
				}
				parent = writer;
			}
			if (key === "diverged") {
				store.appendEvent({ version: 1, key, op: "draft", text: "draft kept writing in original" });
				conflictFiles.push(store.getSessionManager(key).getSessionFile()!, parent.getSessionFile()!);
			}
			// The original owner can close normally after another process has continued the journal.
			store.getSessionManager(key).appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
				kind: "normal",
				reason: "dispose",
				recordedAt: new Date().toISOString(),
			});
		}
		await store.flush();
	} finally {
		await store.close();
	}
	const saved = await BtwSessionStore.readRecords(cwd, cwd);
	expect(saved.map(({ key, draft }) => [key, draft])).toEqual([
		["follow", "continued draft"],
		["other", "common draft"],
	]);
	const reopened = await BtwSessionStore.open(cwd, cwd);
	try {
		expect(reopened.conflicts).toEqual([expect.stringContaining("diverged")]);
		const conflictSnapshots = await Promise.all(conflictFiles.map(file => Bun.file(file).text()));
		const dropSession = SessionManager.prototype.dropSession;
		const blocked = vi.spyOn(SessionManager.prototype, "dropSession").mockImplementation(function (
			this: SessionManager,
			file,
		) {
			return file === middleFile
				? Promise.reject(new Error("middle file cannot be deleted"))
				: dropSession.call(this, file);
		});
		try {
			await expect(reopened.removeSession("follow")).rejects.toThrow("middle file cannot be deleted");
			expect(await Bun.file(originalFile).exists()).toBe(false);
			const stillVisible = await BtwSessionStore.readRecords(cwd, cwd);
			expect(stillVisible.find(record => record.key === "follow")?.draft).toBe("continued draft");
		} finally {
			blocked.mockRestore();
		}
		await reopened.removeSession("follow");
		expect(await Bun.file(middleFile).exists()).toBe(false);
		expect(await Promise.all(conflictFiles.map(file => Bun.file(file).text()))).toEqual(conflictSnapshots);
	} finally {
		await reopened.close();
	}
	expect((await BtwSessionStore.readRecords(cwd, cwd)).map(({ key }) => key)).toEqual(["other"]);
});

it("leaves legacy BTW history intact until a manual migration", async () => {
	using temp = TempDir.createSync("@pi-btw-legacy-migration-");
	const cwd = temp.path();
	const legacyPath = path.join(cwd, "btw-history", "entry-first.json");
	const input = JSON.stringify({
		version: 1,
		id: "first",
		title: "Old topic",
		createdAt: 1,
		anchorLeafId: "anchor",
		model: { provider: "anthropic", id: "claude-sonnet-4-5" },
		sideSessionId: "old-side",
		baseMessages: [],
		turns: [
			{
				input: "Old question",
				timestamp: 2,
				replyText: "Old answer",
				assistantMessage: createAssistantMessage("Old answer"),
			},
		],
		draft: "Keep my draft",
		draftImages: [],
		draftImageLinks: [],
		readThrough: 1,
		phase: "ready",
	});
	await Bun.write(legacyPath, input);
	expect(await BtwSessionStore.readRecords(cwd, cwd)).toEqual([]);
	const store = await BtwSessionStore.open(cwd, cwd);
	try {
		expect(store.getRecords()).toEqual([]);
	} finally {
		await store.close();
	}
	const journals = Array.from(new Bun.Glob("*.jsonl").scanSync(path.join(cwd, "btw-history", "threads")));
	expect(journals).toEqual([]);
	expect(await Bun.file(legacyPath).text()).toBe(input);
});
