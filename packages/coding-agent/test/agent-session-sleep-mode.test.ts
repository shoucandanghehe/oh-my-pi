/**
 * Contract: in sleep mode a dialog that would wait for the user's answer (`ask`, a tool approval, an extension
 * prompt) is refused without being shown, and the refusal reaches the model as the tool's error; entering sleep
 * mode mid-turn tells the running turn at once. Ending sleep mode shows dialogs again.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { trackUserWaits } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/user-wait";
import { SessionStatusLine } from "@oh-my-pi/pi-coding-agent/modes/interactive/status-line";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { tuiSlash } from "./helpers/codingagen-29";
import { useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

describe("AgentSession sleep mode", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(() => {
		tempDir = TempDir.createSync("@pi-sleep-mode-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterEach(async () => {
		if (session) await session.dispose();
		session = undefined;
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	/** Dialogs actually shown to the user. */
	let shown = 0;
	let stepEntered = Promise.withResolvers<void>();
	let stepRelease = Promise.withResolvers<void>();
	const stepSchema = type({});
	/** A foreground step that holds the turn until the test releases it. */
	const stepTool: AgentTool<typeof stepSchema, undefined> = {
		name: "step",
		label: "Step",
		description: "Step",
		parameters: stepSchema,
		async execute() {
			stepEntered.resolve();
			await stepRelease.promise;
			return { content: [{ type: "text", text: "stepped" }], details: undefined };
		},
	};
	const questionSchema = type({});
	/** A tool that waits for the user's answer, as `ask` and approvals do. */
	const questionTool: AgentTool<typeof questionSchema, undefined> = {
		name: "question",
		label: "Question",
		description: "Question",
		parameters: questionSchema,
		async execute() {
			const answer = await session!.waitForUser(async () => {
				shown++;
				return "yes";
			});
			return { content: [{ type: "text", text: `answer: ${answer}` }], details: undefined };
		},
	};
	/** The serialized messages of every model request, in order. */
	const requests: string[] = [];

	function createSession(responses: MockResponse[], sessionManager = SessionManager.inMemory()): AgentSession {
		shown = 0;
		requests.length = 0;
		stepEntered = Promise.withResolvers<void>();
		stepRelease = Promise.withResolvers<void>();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model claude-sonnet-4-5");
		const mock = createMockModel({ responses });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [stepTool as AgentTool, questionTool as AgentTool],
				messages: sessionManager.buildSessionContext().messages,
			},
			convertToLlm,
			streamFn: (model, context, options) => {
				requests.push(JSON.stringify(context.messages));
				return mock.stream(model, context, options);
			},
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
			toolRegistry: new Map([
				[stepTool.name, stepTool as AgentTool],
				[questionTool.name, questionTool as AgentTool],
			]),
		});
		return session;
	}

	const call = (name: string): MockResponse => ({
		content: [{ type: "toolCall", name, arguments: {} }],
		stopReason: "toolUse",
	});
	const questionResults = (messages: AgentMessage[]) =>
		messages.flatMap(message =>
			message.role === "toolResult" && message.toolName === "question"
				? [{ isError: message.isError, text: message.content.map(c => (c.type === "text" ? c.text : "")).join("") }]
				: [],
		);

	it("tells a running turn at once, refuses dialogs while asleep, and shows them again after waking", async () => {
		const target = createSession([
			call("step"),
			call("question"),
			{ content: ["done"] },
			call("question"),
			{ content: ["done again"] },
		]);

		const running = target.prompt("go");
		await stepEntered.promise;
		await target.setSleepModeState({ authorization: "superseded grant" });
		await target.setSleepModeState({ authorization: "may restart the training job" });
		stepRelease.resolve();
		await running;

		expect(requests[0]).not.toContain("Sleep mode ON");
		expect(requests[1]).toContain("Sleep mode ON");
		expect(requests[1]).toContain("may restart the training job");
		expect(requests[1]).not.toContain("superseded grant");
		expect(shown).toBe(0);
		const [refused] = questionResults(target.agent.state.messages);
		expect(refused?.isError).toBe(true);
		expect(refused?.text).toContain("The user is asleep (sleep mode)");

		await target.setSleepModeState(undefined);
		await target.prompt("again");

		expect(requests[3]).toContain("Sleep mode OFF");
		expect(shown).toBe(1);
		expect(questionResults(target.agent.state.messages)[1]).toEqual({ isError: false, text: "answer: yes" });
	});

	it("steers a wake-up into a running turn and retires its grant on subsequent turns", async () => {
		const target = createSession([call("step"), call("question"), { content: ["done"] }, { content: ["again"] }]);
		await target.setSleepModeState({ authorization: "restart A" });
		const running = target.prompt("go");
		await stepEntered.promise;
		await target.setSleepModeState(undefined);
		stepRelease.resolve();
		await running;

		expect(requests[1]).toContain("Sleep mode OFF");
		expect(shown).toBe(1);
		await target.prompt("continue");
		expect(requests[3]).toContain("Sleep mode OFF");
		expect(requests[3]).not.toContain("restart A");
	});

	it("keeps the dialog gate, status and model instructions with the selected session across /new and /sleep off", async () => {
		const dir = tempDir.join("sessions");
		const manager = SessionManager.create(tempDir.path(), dir, undefined, { suppressBreadcrumb: true });
		const target = createSession(
			Array.from({ length: 4 }, () => ({ content: ["done"] })),
			manager,
		);
		const statusLine = new SessionStatusLine(target, { deferStartupReads: true });
		const tui = tuiSlash({ session: target, statusLine });
		try {
			await tui.run("/sleep may restart A");
			await target.prompt("first");
			expect(statusLine.facts().hooks).toContain("Sleep mode");
			await manager.flush();
			const file = manager.getSessionFile()!;

			expect(await target.newSession()).toBe(true);
			statusLine.refresh();
			expect(statusLine.facts().hooks).not.toContain("Sleep mode");
			expect(await target.waitForUser(async () => "shown")).toBe("shown");
			await target.prompt("second");
			expect(requests[1]).not.toContain("Sleep mode ON");
			expect(requests[1]).not.toContain("may restart A");

			await tui.run("/sleep off");
			expect(await target.switchSession(file, { keepModel: true })).toBe(true);
			statusLine.refresh();
			expect(statusLine.facts().hooks).toContain("Sleep mode");
			await expect(target.waitForUser(async () => "shown")).rejects.toThrow("The user is asleep");
			await target.prompt("back in A");
			expect(requests[2]).toContain("Sleep mode ON");
			expect(requests[2]).toContain("may restart A");

			await tui.run("/sleep off");
			expect(statusLine.facts().hooks).not.toContain("Sleep mode");
			expect(await target.waitForUser(async () => "shown")).toBe("shown");
			await target.prompt("awake");
			expect(requests[3]).toContain("Sleep mode OFF");
			expect(requests[3]).not.toContain("may restart A");
			await target.dispose();

			const reopened = createSession([{ content: ["done"] }], await SessionManager.open(file, dir));
			expect(await reopened.waitForUser(async () => "shown")).toBe("shown");
			await reopened.prompt("still awake");
			expect(requests[0]).toContain("Sleep mode OFF");
			expect(requests[0]).not.toContain("may restart A");
		} finally {
			statusLine.dispose();
		}
	});

	it("rewinds reauthorization and revocation with the branch, not the last journal entry", async () => {
		const target = createSession(Array.from({ length: 3 }, () => ({ content: ["done"] })));
		await target.setSleepModeState({ authorization: "restart A" });
		const first = target.sessionManager.getLeafId()!;
		await target.setSleepModeState({ authorization: "restart B" });
		const second = target.sessionManager.getLeafId()!;
		await target.setSleepModeState(undefined);
		const awake = target.sessionManager.getLeafId()!;

		await target.navigateTree(first, { summarize: false });
		await expect(target.waitForUser(async () => "shown")).rejects.toThrow("The user is asleep");
		await target.prompt("first grant");
		expect(requests[0]).toContain("restart A");
		expect(requests[0]).not.toContain("restart B");
		await target.navigateTree(second, { summarize: false });
		expect(target.getSleepModeState()?.authorization).toBe("restart B");
		await target.prompt("second grant");
		expect(requests[1]).toContain("restart B");
		expect(requests[1]).not.toContain("restart A");
		await target.navigateTree(awake, { summarize: false });
		expect(await target.waitForUser(async () => "shown")).toBe("shown");
		await target.prompt("wake");
		expect(requests[2]).toContain("Sleep mode OFF");
		expect(requests[2]).not.toContain("Sleep mode ON");
	});

	it("restores a pre-metadata sleep directive even when compaction omitted its turn", async () => {
		const manager = SessionManager.inMemory();
		manager.appendCustomMessageEntry(
			"sleep-mode-context",
			"<sleep-mode>\nSleep mode ON: the user is asleep\n<user-authorization>\nrestart A\n</user-authorization>\n</sleep-mode>",
			false,
		);
		manager.appendCompaction("Progress so far", undefined, "", 1000);
		const target = createSession([{ content: ["done"] }, { content: ["done"] }], manager);
		await expect(target.waitForUser(async () => "shown")).rejects.toThrow("The user is asleep");
		expect(target.getSleepModeState()?.authorization).toBe("restart A");
		await target.prompt("resume");
		expect(requests[0]).toContain("Sleep mode ON");
		expect(requests[0]).toContain("restart A");

		await target.resetSessionContext();
		expect(await target.waitForUser(async () => "shown")).toBe("shown");
		await target.prompt("cleared");
		expect(requests[1]).not.toContain("restart A");
	});

	it("refuses timed extension dialogs before the UI sees them", async () => {
		const target = createSession([]);
		const confirm = vi.fn(async () => true);
		const ui = trackUserWaits({ confirm } as unknown as ExtensionUIContext, (dialog, timed) =>
			target.waitForUser(dialog, timed),
		);
		await target.setSleepModeState({});
		await expect(ui.confirm("Question", "Continue?", { timeout: 1000 })).rejects.toThrow("The user is asleep");
		expect(confirm).not.toHaveBeenCalled();

		await target.setSleepModeState(undefined);
		expect(await ui.confirm("Question", "Continue?", { timeout: 1000 })).toBe(true);
		expect(confirm).toHaveBeenCalledTimes(1);
	});
});
