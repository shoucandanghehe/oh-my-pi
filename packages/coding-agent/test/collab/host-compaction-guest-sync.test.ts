/**
 * Contract: a joined guest's replicated model context matches the host's —
 * after a compaction (#9781), across omitted tool-start records, after a /clear,
 * and on a branch a tree move created. A real host SessionManager broadcasts
 * through CollabHost; a real CollabGuestLink backed by a real AgentSession applies it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as os from "node:os";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { tryAcquireSessionLease } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { refreshDirsFromEnv, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { defer, guestContext, hostContext, runDeferred, startHost, until } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

// The guest writes its replica under getConfigRootDir(): keep it out of the real ~/.omp.
const homeDir = TempDir.createSync("pi-collab-guest-home-");
const authStorage = createInMemoryAuthStorage();
let modelRegistry: ModelRegistry;
let model: Model;
let homedirSpy: Mock<typeof os.homedir>;

beforeAll(() => {
	homedirSpy = spyOn(os, "homedir").mockReturnValue(homeDir.path());
	refreshDirsFromEnv();
	installInMemoryRelay();
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage);
	model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
});

afterEach(runDeferred);

afterAll(async () => {
	uninstallInMemoryRelay();
	authStorage.close();
	homedirSpy.mockRestore();
	refreshDirsFromEnv();
	await homeDir.remove().catch(() => {});
});

/** Host `hostManager` and join it from a real guest session; returns that session. */
async function joinedGuest(hostManager: SessionManager, link?: string): Promise<AgentSession> {
	const hostLink = link ?? (await startHost(hostContext({ sessionManager: hostManager }))).link;
	const dir = TempDir.createSync("pi-collab-guest-sync-");
	const manager = SessionManager.create(dir.path(), dir.path());
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
	const session = new AgentSession({ agent, sessionManager: manager, settings: Settings.isolated(), modelRegistry });
	const guest = new CollabGuestLink(guestContext({ sessionManager: manager, session }));
	defer(async () => {
		await guest.leave("test cleanup").catch(() => {});
		await session.dispose().catch(() => {});
		await dir.remove().catch(() => {});
	});
	await guest.join(hostLink);
	return session;
}

/** What a model context holds of each message: its role and its content. */
const contextView = (messages: readonly AgentMessage[]) =>
	messages.map(message => ({ role: message.role, ...("content" in message && { content: message.content }) }));

/** Wait for the guest to hold `lastId`, then check its model context is the host's; returns the host's roles. */
async function expectHostContext(session: AgentSession, hostManager: SessionManager, lastId: string) {
	await until(() => session.sessionManager.getEntry(lastId) !== undefined, "guest never received the last entry");
	const hostContext = contextView(hostManager.buildSessionContext().messages);
	expect(contextView(session.messages)).toEqual(hostContext);
	return hostContext.map((message): string => message.role);
}

function seeded(...contents: string[]): { manager: SessionManager; ids: string[] } {
	const manager = SessionManager.inMemory();
	const ids = contents.map(content =>
		content === "reply"
			? manager.appendMessage(createAssistantMessage(content))
			: manager.appendMessage({ role: "user", content, timestamp: 0 }),
	);
	return { manager, ids };
}

function readResult(text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 3,
	};
}

/** One tool turn as AgentSession writes it, including the `tool_execution_start` record the host never sends. */
function appendToolTurn(manager: SessionManager): string {
	manager.appendMessage({ role: "user", content: "read a.txt", timestamp: 1 });
	const call: AssistantMessage = {
		...createAssistantMessage(""),
		content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.txt" } }],
		stopReason: "toolUse",
	};
	manager.appendMessage(call);
	manager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
		toolCallId: "call-1",
		toolName: "read",
		startedAt: new Date(0).toISOString(),
	});
	const toolId = manager.appendMessage(readResult("heavy tool output"));
	manager.appendMessage(createAssistantMessage("done"));
	return toolId;
}

const TOOL_TURN_ROLES = ["user", "user", "assistant", "toolResult", "assistant", "user"];

describe("collab host compaction → guest sync (#9781)", () => {
	it("collapses the guest's context behind the summary, keeping its own replica id and lease across the resync", async () => {
		const {
			manager: hostManager,
			ids: [, , keptId],
		} = seeded("first", "reply", "keep");
		const session = await joinedGuest(hostManager);
		await until(() => session.messages.length === 3, "snapshot never replicated");
		expect(session.messages.map(m => ("content" in m && typeof m.content === "string" ? m.content : m.role))).toEqual(
			["first", "assistant", "keep"],
		);

		// The lease is keyed by session id: sharing the host's would let a guest displace the host.
		const replicaId = session.sessionManager.getSessionId();
		expect(replicaId).not.toBe(hostManager.getSessionId());
		expect(session.sessionManager.getHeader()?.parentSession).toBe(hostManager.getSessionId());
		// `omp gc` probes this lease: an idle joined guest's replica is live.
		const leaseFree = () => {
			const probe = tryAcquireSessionLease(replicaId);
			probe?.release();
			return probe !== null;
		};
		expect(leaseFree()).toBe(false);

		hostManager.appendCompaction("SUMMARY", undefined, keptId, 100);
		await until(() => session.messages[0]?.role === "compactionSummary", "compaction never applied");
		expect(session.messages).toHaveLength(2);
		expect(session.messages).toMatchObject([
			{ role: "compactionSummary", summary: "SUMMARY" },
			{ role: "user", content: "keep" },
		]);
		expect(session.sessionManager.getSessionId()).toBe(replicaId);
		expect(leaseFree()).toBe(false);

		// A live message after compaction builds on the compacted base, not the stale history.
		const afterId = hostManager.appendMessage({ role: "user", content: "after", timestamp: 0 });
		expect(await expectHostContext(session, hostManager, afterId)).toEqual(["compactionSummary", "user", "user"]);
	});
});

describe("collab host → guest: entries linked past entries guests never receive", () => {
	it("keeps the whole context of a tool turn the host appends live", async () => {
		const { manager } = seeded("seed");
		const session = await joinedGuest(manager);
		await until(() => session.messages.length === 1, "snapshot never replicated");
		appendToolTurn(manager);
		const lastId = manager.appendMessage({ role: "user", content: "after", timestamp: 9 });
		expect(await expectHostContext(session, manager, lastId)).toEqual(TOOL_TURN_ROLES);
		expect(contextView(session.buildDisplaySessionContext().messages)).toEqual(contextView(session.messages));
	});

	it("replays live and snapshot revisions without erasing the raw tool result", async () => {
		const { manager } = seeded("seed");
		const resultId = appendToolTurn(manager);
		const result = manager.getEntry(resultId);
		if (result?.type !== "message" || result.message.role !== "toolResult") throw new Error("Expected tool result");
		const { link } = await startHost(hostContext({ sessionManager: manager }));
		const liveGuest = await joinedGuest(manager, link);
		await manager.appendContextRevision([{ ...result, message: readResult("short tool output") }]);
		const revisionId = manager.getLeafId()!;
		await expectHostContext(liveGuest, manager, revisionId);
		const snapshotGuest = await joinedGuest(manager, link);
		await expectHostContext(snapshotGuest, manager, revisionId);
		for (const guest of [liveGuest, snapshotGuest]) {
			expect(guest.sessionManager.getEntry(resultId)).toMatchObject({
				message: { content: [{ type: "text", text: "heavy tool output" }] },
			});
		}

		const markerId = manager.branchWithSummary(resultId, "");
		await expectHostContext(liveGuest, manager, markerId);
		expect(liveGuest.messages.at(-1)).toMatchObject({
			content: [{ type: "text", text: "heavy tool output" }],
		});
	});

	it("rewinds live and joining guests before a revision without a summary, then extends that branch", async () => {
		const {
			manager,
			ids: [rootId],
		} = seeded("seed");
		const resultId = appendToolTurn(manager);
		const target = manager.getLeafId()!;
		const result = manager.getEntry(resultId);
		if (result?.type !== "message" || result.message.role !== "toolResult") throw new Error("Expected tool result");
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: manager.buildSessionContext().messages },
		});
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry,
		});
		defer(() => session.dispose());
		const { link } = await startHost(hostContext({ sessionManager: manager, session }));
		const live = await joinedGuest(manager, link);
		await manager.appendContextRevision([{ ...result, message: readResult("short tool output") }]);
		const revisionId = manager.getLeafId()!;
		await expectHostContext(live, manager, revisionId);
		expect(live.messages.find(m => m.role === "toolResult")).toEqual(readResult("short tool output"));

		const navigation = { summarize: false, requireIdle: true, allowAskReopen: true };
		expect((await session.navigateTree(target, navigation)).cancelled).toBe(false);
		expect(manager.getLeafId()).toBe(target);
		expect(session.messages.find(m => m.role === "toolResult")).toEqual(readResult("heavy tool output"));
		const cold = await joinedGuest(manager, link);
		expect(cold.sessionManager.getLeafId()).toBe(target);
		await until(() => live.sessionManager.getLeafId() === target, "guest did not follow the host's rewind");
		for (const guest of [live, cold]) {
			expect(guest.sessionManager.getEntry(revisionId)?.type).toBe("context_revision");
			expect(contextView(guest.messages)).toEqual(contextView(session.messages));
		}

		const after = manager.appendMessage({ role: "user", content: "after", timestamp: 42 });
		for (const guest of [live, cold]) {
			expect(await expectHostContext(guest, manager, after)).toEqual(TOOL_TURN_ROLES);
			expect(guest.messages.find(m => m.role === "toolResult")).toEqual(readResult("heavy tool output"));
		}

		// Do not wait for either replica between the move and the next append.
		expect((await session.navigateTree(revisionId, navigation)).cancelled).toBe(false);
		const next = manager.appendMessage({ role: "user", content: "revisited", timestamp: 43 });
		for (const guest of [live, cold]) {
			await expectHostContext(guest, manager, next);
			expect(guest.messages.find(m => m.role === "toolResult")).toEqual(readResult("short tool output"));
		}

		// Editing the very first request selects null, even with the old tree still in the file.
		expect((await session.navigateTree(rootId, navigation)).cancelled).toBe(false);
		const atRoot = await joinedGuest(manager, link);
		for (const guest of [live, cold, atRoot]) {
			await until(() => guest.sessionManager.getLeafId() === null, "guest did not reset its leaf");
			expect(guest.messages).toEqual([]);
		}
	});

	it("gives a joining guest the whole context of a session whose tool result's parent the host never sends", async () => {
		const { manager } = seeded("seed");
		appendToolTurn(manager);
		const lastId = manager.appendMessage({ role: "user", content: "after", timestamp: 9 });
		const session = await joinedGuest(manager);
		expect(await expectHostContext(session, manager, lastId)).toEqual(TOOL_TURN_ROLES);
		expect(contextView(session.buildDisplaySessionContext().messages)).toEqual(contextView(session.messages));
	});

	it("keeps the kept tool turn in the guest's context when the host compacts after it", async () => {
		const { manager } = seeded("seed");
		const session = await joinedGuest(manager);
		await until(() => session.messages.length === 1, "snapshot never replicated");
		const keptId = manager.appendMessage({ role: "user", content: "keep", timestamp: 1 });
		appendToolTurn(manager);
		manager.appendCompaction("SUMMARY", undefined, keptId, 100);
		const lastId = manager.appendMessage({ role: "user", content: "after", timestamp: 9 });
		expect(await expectHostContext(session, manager, lastId)).toEqual(["compactionSummary", ...TOOL_TURN_ROLES]);
	});

	// Answering an `ask` again from `/tree` puts a second result under the call's start record.
	it("gives a joining guest the host's branch after a tree move answers a tool call again", async () => {
		const { manager } = seeded("seed");
		const toolStartId = manager.getEntry(appendToolTurn(manager))?.parentId;
		if (!toolStartId) throw new Error("Expected the tool result's parent");
		manager.branch(
			manager.appendMessageToBranch(readResult("answered again"), toolStartId, { preserveActiveLeaf: false }),
		);
		const lastId = manager.appendMessage({ role: "user", content: "after", timestamp: 9 });
		const session = await joinedGuest(manager);
		expect(await expectHostContext(session, manager, lastId)).toEqual([
			"user",
			"user",
			"assistant",
			"toolResult",
			"user",
		]);
	});

	it("gives a joining guest only the conversation after the host's /clear", async () => {
		const { manager } = seeded("before clear", "reply");
		manager.appendResetBoundary();
		const lastId = manager.appendMessage({ role: "user", content: "after clear", timestamp: 1 });
		const session = await joinedGuest(manager);
		await expectHostContext(session, manager, lastId);
		expect(contextView(session.messages)).toEqual([{ role: "user", content: "after clear" }]);
	});

	// A walk that loops runs synchronously, so no timer can end it; the runner's process timeout does.
	it("gives a joining guest the message under a parent cycle of entries guests never receive", async () => {
		const manager = SessionManager.inMemory();
		const timestamp = new Date(0).toISOString();
		manager.ingestReplicatedEntry({ type: "custom", customType: "corrupt", id: "c1", parentId: "c2", timestamp });
		manager.ingestReplicatedEntry({ type: "custom", customType: "corrupt", id: "c2", parentId: "c1", timestamp });
		manager.ingestReplicatedEntry({
			type: "message",
			id: "m1",
			parentId: "c1",
			timestamp,
			message: { role: "user", content: "under the cycle", timestamp: 0 },
		});
		const session = await joinedGuest(manager);
		await until(() => session.sessionManager.getEntry("m1") !== undefined, "guest never received m1");
		expect(contextView(session.messages)).toEqual([{ role: "user", content: "under the cycle" }]);
	});
});
