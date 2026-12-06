/**
 * `/tan` inherits the parent's conversation for context, not as new memory.
 * The clone sends the parent's recalled prompt unchanged and retains only
 * the work added to its own transcript.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { TempDir } from "@oh-my-pi/pi-utils";
import { luna, mockSessionStream, muse, openMockSession, runTanJob } from "../helpers/Ucodingagen10";

const MEMORY = "The deploy host is alpha-7.";

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

function createParent(dir: TempDir, auth: AuthStorage, settings: Settings, toolNames: string[] = []) {
	return openMockSession(dir, auth, {
		settings,
		sessionManager: SessionManager.create(dir.path(), dir.join("parent"), undefined, { suppressBreadcrumb: true }),
		toolNames,
	});
}

function runCommand(session: AgentSession, command: string) {
	return executeAcpBuiltinSlashCommand(command, {
		session,
		sessionManager: session.sessionManager,
		settings: session.settings,
		cwd: session.sessionManager.getCwd(),
		output: () => {},
		refreshCommands: () => {},
		reloadPlugins: async () => {},
	});
}

async function runTan(parent: AgentSession, work: string, onClone: () => Promise<void>) {
	const realCreate = sdk.createAgentSession;
	vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
		const created = await realCreate(options);
		await onClone();
		return created;
	});
	await runTanJob(parent, work);
}

it("sends the parent's recalled system prompt unchanged from a /tan clone", async () => {
	using dir = TempDir.createSync("omp-tan-memory-recall-");
	const auth = await AuthStorage.create(dir.join("auth.db"));
	auth.keys.setRuntime("muse-code", "test-key");
	const systemPrompts: string[][] = [];
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
	mockSessionStream("alpha-7", (_model, context) => {
		systemPrompts.push([...(context.systemPrompt ?? [])]);
	});
	// Sessions start Mnemopi in the background: [parent, clone] settle as each start finishes.
	const mnemopiStarts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const realStart = mnemopiBackend.start;
	const pendingStarts = [...mnemopiStarts];
	vi.spyOn(mnemopiBackend, "start").mockImplementation(async options => {
		await realStart.call(mnemopiBackend, options);
		pendingStarts.shift()?.resolve();
	});
	const settings = Settings.isolated({
		"marketplace.autoUpdate": "off",
		"compaction.enabled": false,
		"task.enableLsp": false,
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		"mnemopi.autoRetain": false,
		"mnemopi.recallRelevance": "off",
	});
	try {
		const parent = await createParent(dir, auth, settings);
		try {
			await mnemopiStarts[0]!.promise;
			await getMnemopiSessionState(parent)!.rememberScoped(MEMORY);
			await parent.prompt("Where is the deploy host?");
			await parent.prompt("And which host serves staging?");
			const parentPrompt = systemPrompts.at(-1)!;
			expect(parentPrompt.join("\n").split(MEMORY)).toHaveLength(2);

			const requestsBeforeClone = systemPrompts.length;
			await runTan(parent, "Check the deploy host", () => mnemopiStarts[1]!.promise);
			const clonePrompt = systemPrompts[requestsBeforeClone];
			expect(clonePrompt).toEqual(parentPrompt);
		} finally {
			await parent.dispose();
		}
	} finally {
		auth.close();
	}
});

it("retains only new /tan turns in a separate Hindsight document", async () => {
	using dir = TempDir.createSync("omp-tan-hindsight-retain-");
	const auth = await AuthStorage.create(dir.join("auth.db"));
	auth.keys.setRuntime("muse-code", "test-key");
	const apiUrl = "http://hindsight.test";
	const documents = new Map<string, string>();
	const parentRetained = Promise.withResolvers<void>();
	const forkRetained = Promise.withResolvers<void>();
	const captureRetain = async (input: string | URL | Request, init?: RequestInit | BunFetchRequestInit) => {
		const url = String(input);
		if (!url.startsWith(`${apiUrl}/`)) throw new Error(`Unexpected request: ${url}`);
		if (url.endsWith("/memories") && init?.method === "POST") {
			const { items }: { items: { document_id: string; content: string }[] } = JSON.parse(String(init.body));
			for (const item of items) {
				documents.set(item.document_id, item.content);
				(item.document_id.includes(":tan:") ? forkRetained : parentRetained).resolve();
			}
		}
		return Response.json({});
	};
	const fetchMock = Object.assign(captureRetain, { preconnect: globalThis.fetch.preconnect });
	vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
	let reply = "The parent deploy host is alpha-7.";
	mockSessionStream(() => reply);
	const parentStarted = Promise.withResolvers<void>();
	const cloneStarted = Promise.withResolvers<void>();
	const realStart = hindsightBackend.start;
	vi.spyOn(hindsightBackend, "start").mockImplementation(async options => {
		await realStart.call(hindsightBackend, options);
		(options.session.sessionId.includes(":tan:") ? cloneStarted : parentStarted).resolve();
	});
	const settings = Settings.isolated({
		"marketplace.autoUpdate": "off",
		"compaction.enabled": false,
		"task.enableLsp": false,
		"memory.backend": "hindsight",
		"hindsight.apiUrl": apiUrl,
		"hindsight.autoRecall": false,
		"hindsight.mentalModelsEnabled": false,
		"hindsight.retainEveryNTurns": 1,
	});
	try {
		const parent = await createParent(dir, auth, settings);
		try {
			await parentStarted.promise;
			await parent.prompt("Parent transcript: the deploy host is alpha-7.");
			await parentRetained.promise;
			const parentDocument = documents.get(parent.sessionId);
			expect(parentDocument).toContain("the deploy host is alpha-7");
			expect(parentDocument).toContain("The parent deploy host is alpha-7.");
			reply = "Staging deploys from beta-2.";

			await runTan(parent, "Tan transcript: inspect staging.", () => cloneStarted.promise);
			await forkRetained.promise;
			const forkDocument = [...documents].find(([id]) => id.startsWith(`${parent.sessionId}:tan:`))?.[1];
			expect(forkDocument).toContain("inspect staging");
			expect(forkDocument).toContain("Staging deploys from beta-2.");
			expect(forkDocument).not.toContain("the deploy host is alpha-7");
			expect(forkDocument).not.toContain("The parent deploy host is alpha-7.");
			expect(documents.get(parent.sessionId)).toBe(parentDocument);
		} finally {
			await parent.dispose();
		}
	} finally {
		auth.close();
	}
});

it("keeps memory off on resume, restores it with /memory on, and never replays excluded turns to Hindsight retention", async () => {
	using dir = TempDir.createSync("@omp-session-memory-off-");
	const auth = await AuthStorage.create(dir.join("auth.db"));
	auth.keys.setRuntime("muse-code", "test-key");
	const retained: string[] = [];
	const systemPrompts: string[] = [];
	mockSessionStream("Test reply.", (_model, context) => {
		systemPrompts.push((context.systemPrompt ?? []).join("\n"));
	});
	const fetchMock: typeof fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			if (!String(input).startsWith("http://hindsight.test/")) throw new Error(`Unexpected request: ${input}`);
			if (String(input).endsWith("/memories") && init?.method === "POST") {
				const { items }: { items: { content: string }[] } = JSON.parse(String(init.body));
				retained.push(...items.map(item => item.content));
			}
			return Response.json({});
		},
		{ preconnect: globalThis.fetch.preconnect },
	);
	vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
	const settings = Settings.isolated({
		"marketplace.autoUpdate": "off",
		"compaction.enabled": false,
		"memory.backend": "hindsight",
		"hindsight.apiUrl": "http://hindsight.test",
		"hindsight.autoRecall": false,
		"hindsight.autoRetain": false,
		"hindsight.mentalModelsEnabled": false,
	});
	let session: AgentSession | undefined;
	let child: AgentSession | undefined;
	try {
		const current = (session = await createParent(dir, auth, settings, ["recall", "retain"]));
		await current.applyMemoryBackend();
		const instructions = "This agent has long-term memory.";
		await current.prompt("eligible-before-off");
		expect(systemPrompts.at(-1)).toContain(instructions);
		const originalFile = current.sessionFile!;
		const staleRetain = current.getToolByName("retain")!;
		child = await openMockSession(dir, auth, {
			settings: settings.overlay({ "autolearn.enabled": true }),
			sessionManager: SessionManager.inMemory(dir.path()),
			agentId: "memory-test-child",
			taskDepth: 1,
			parentMemoryScope: current.createSubagentMemoryScope(),
			toolNames: ["recall"],
		});
		await child.prompt("child eligible before");
		expect(systemPrompts.at(-1)).toContain(instructions);
		await runCommand(current, "/memory off");
		expect(current.getToolByName("retain")).toBeUndefined();
		await expect(staleRetain.execute("stale-retain", { items: [{ content: "blocked write" }] })).rejects.toThrow(
			"Memory is off for this session.",
		);
		await current.prompt("excluded-before-resume");
		expect(systemPrompts.at(-1)).not.toContain(instructions);
		await child.prompt("child excluded while parent memory is off");
		expect(systemPrompts.at(-1)).not.toContain(instructions);
		expect(child.getToolByName("recall")).toBeUndefined();

		await current.newSession();
		await current.prompt("independent-session");
		expect(systemPrompts.at(-1)).toContain(instructions);
		await current.switchSession(originalFile);
		await current.prompt("excluded-after-resume");
		expect(systemPrompts.at(-1)).not.toContain(instructions);
		expect(current.getToolByName("recall")).toBeUndefined();
		await runCommand(current, "/memory enqueue");
		expect(retained).toEqual([]);

		await runCommand(current, "/memory on");
		await current.prompt("eligible-after-on");
		expect(systemPrompts.at(-1)).toContain(instructions);
		expect(current.getToolByName("recall")).toBeDefined();
		await child.prompt("child eligible again");
		expect(systemPrompts.at(-1)).toContain(instructions);
		expect(child.getToolByName("recall")).toBeDefined();
		expect(child.getToolByName("learn")).toBeUndefined();
		await runCommand(current, "/memory enqueue");
		expect(retained.join("\n")).toContain("eligible-before-off");
		expect(retained.join("\n")).toContain("eligible-after-on");
		expect(retained.join("\n")).not.toContain("excluded-");
		expect(retained.join("\n")).not.toContain("independent-session");
	} finally {
		await child?.dispose();
		await session?.dispose();
		auth.close();
	}
});

it("pauses memory for a configured model on launch, switch, and resume without backfilling those turns", async () => {
	using dir = TempDir.createSync("@omp-model-memory-off-");
	const auth = await AuthStorage.create(dir.join("auth.db"));
	auth.keys.setRuntime(muse.provider, "test-key");
	auth.keys.setRuntime(luna.provider, "test-key");
	const offModel = `${luna.provider}/${luna.id}`;
	const onModel = `${muse.provider}/${muse.id}`;
	const configPath = dir.join("memory.yml");
	await Bun.write(configPath, Bun.YAML.stringify({ memory: { backend: "hindsight", disabledModels: [offModel] } }));
	const settings = await Settings.loadIsolated({
		inMemory: true,
		cwd: dir.path(),
		agentDir: dir.path(),
		configFiles: [configPath],
		overrides: {
			"marketplace.autoUpdate": "off",
			"compaction.enabled": false,
			"hindsight.apiUrl": "http://hindsight.test",
			"hindsight.autoRecall": true,
			"hindsight.autoRetain": false,
			"hindsight.mentalModelsEnabled": false,
		},
	});
	const recallQueries: string[] = [];
	const retained: string[] = [];
	const fetchMock: typeof fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (!url.startsWith("http://hindsight.test/")) throw new Error(`Unexpected request: ${url}`);
			if (url.endsWith("/memories/recall")) {
				const { query }: { query: string } = JSON.parse(String(init?.body));
				recallQueries.push(query);
				return Response.json({ results: [{ text: MEMORY, type: "world" }] });
			}
			if (url.endsWith("/memories") && init?.method === "POST") {
				const { items }: { items: { content: string }[] } = JSON.parse(String(init.body));
				retained.push(...items.map(item => item.content));
			}
			return Response.json({});
		},
		{ preconnect: globalThis.fetch.preconnect },
	);
	vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
	const requests: { model: string; hasMemory: boolean; hasRecall: boolean }[] = [];
	mockSessionStream("Test reply.", (model, context) => {
		requests.push({
			model: `${model.provider}/${model.id}`,
			hasMemory: (context.systemPrompt ?? []).join("\n").includes(MEMORY),
			hasRecall: context.tools?.some(tool => tool.name === "recall") === true,
		});
	});
	let session: AgentSession | undefined;
	try {
		const current = (session = await openMockSession(dir, auth, {
			model: luna,
			settings,
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions"), undefined, {
				suppressBreadcrumb: true,
			}),
			toolNames: ["recall", "retain"],
		}));
		await current.prompt("excluded-at-launch");
		expect(requests.at(-1)).toEqual({ model: offModel, hasMemory: false, hasRecall: false });
		expect(recallQueries).toEqual([]);

		await runCommand(current, `/model ${onModel}`);
		await current.prompt("eligible-after-switching-away");
		expect(requests.at(-1)).toEqual({ model: onModel, hasMemory: true, hasRecall: true });
		expect(recallQueries).toEqual([expect.stringContaining("eligible-after-switching-away")]);
		expect(recallQueries[0]).not.toContain("excluded-at-launch");

		await runCommand(current, `/model ${offModel}`);
		await current.prompt("excluded-after-switch");
		expect(requests.at(-1)).toEqual({ model: offModel, hasMemory: false, hasRecall: false });
		const file = current.sessionFile!;
		await current.dispose();
		session = undefined;

		const resumed = (session = await openMockSession(dir, auth, {
			model: undefined,
			settings,
			sessionManager: await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true }),
			toolNames: ["recall", "retain"],
		}));
		await resumed.prompt("excluded-after-resume");
		expect(requests.at(-1)).toEqual({ model: offModel, hasMemory: false, hasRecall: false });

		await runCommand(resumed, "/memory off");
		await runCommand(resumed, `/model ${onModel}`);
		await resumed.prompt("excluded-by-manual-off");
		expect(requests.at(-1)).toEqual({ model: onModel, hasMemory: false, hasRecall: false });

		await runCommand(resumed, "/memory on");
		await resumed.prompt("eligible-after-manual-on");
		expect(requests.at(-1)).toEqual({ model: onModel, hasMemory: true, hasRecall: true });
		await runCommand(resumed, "/memory enqueue");
		expect(retained.join("\n")).toContain("eligible-after-switching-away");
		expect(retained.join("\n")).toContain("eligible-after-manual-on");
		expect(retained.join("\n")).not.toContain("excluded-");
	} finally {
		await session?.dispose();
		auth.close();
	}
});
