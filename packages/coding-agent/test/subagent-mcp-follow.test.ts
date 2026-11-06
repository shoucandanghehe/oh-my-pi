import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { followMCPTools } from "@oh-my-pi/pi-coding-agent/task/executor";
import { cfgBrowserEnabled } from "@oh-my-pi/pi-coding-agent/tools/browser/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LOADED_TOOL, LOADER_TOOL } from "./fixtures/lazy-loader-mcp";
import { manyToolName } from "./fixtures/many-tools-mcp";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "many-tools-mcp.ts");

function fixtureConfig(): MCPStdioServerConfig {
	return { type: "stdio", command: process.execPath, args: [FIXTURE_PATH] };
}

function serversOf(session: AgentSession): string[] {
	const servers = new Set<string>();
	for (const name of session.getEnabledToolNames()) {
		const match = /^mcp__([a-z]+)_/.exec(name);
		if (match?.[1]) servers.add(match[1]);
	}
	return [...servers].sort();
}

describe("subagent session MCP tools follow the shared manager", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let manager: MCPManager;
	const sessions: AgentSession[] = [];

	beforeEach(async () => {
		dir = await TempDir.create("@omp-subagent-mcp-follow-");
		authStorage = await AuthStorage.create(dir.join("auth.db"));
		authStorage.keys.setRuntime("openai", "test-key");
		manager = new MCPManager(dir.path(), async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose().catch(() => {});
		await manager.disconnectAll();
		authStorage.close();
		vi.restoreAllMocks();
		await dir.remove();
	});

	async function reload(...servers: string[]): Promise<void> {
		await manager.disconnectAll();
		await manager.connectServers(Object.fromEntries(servers.map(name => [name, fixtureConfig()])), {}, undefined, 0);
		for (const session of sessions) await session.runToolRegistryMutation(async () => undefined);
	}

	async function spawnChild(scope: string, customTools: CustomTool[] = [], settings = Settings.isolated()) {
		const follower = followMCPTools(manager, { scope }, new Set(customTools.map(tool => tool.name)));
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			modelRegistry: new ModelRegistry(authStorage),
			sessionManager: SessionManager.inMemory(),
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			skipPythonPreflight: true,
			mcpManager: manager,
			mcpTools: follower.proxyTools(),
			mcpToolScope: follower.scope,
			parentTaskPrefix: scope,
			customTools,
		});
		sessions.push(session);
		follower.bind(session);
		return session;
	}

	it("adds and removes a live child's MCP tools across parent reloads", async () => {
		await reload("alpha");
		const child = await spawnChild("Follow-1");
		expect(serversOf(child)).toEqual(["alpha"]);

		// Parent: `/mcp add bravo`, then `/mcp reload`.
		await reload("alpha", "bravo");
		expect(serversOf(child)).toEqual(["alpha", "bravo"]);

		// Parent: remove alpha, then `/mcp reload`. Its proxies must leave the child too.
		await reload("bravo");
		expect(serversOf(child)).toEqual(["bravo"]);
	}, 20_000);

	it("keeps tools loaded by a child in its own scope after a browser setting change", async () => {
		await manager.connectServers(
			{
				alpha: {
					type: "stdio",
					command: process.execPath,
					args: [path.join(import.meta.dir, "fixtures", "lazy-loader-mcp.ts")],
				},
			},
			{},
			undefined,
			0,
		);
		const child = await spawnChild("Follow-browser", [], Settings.isolated({ "browser.enabled": false }));
		const loader = child.getToolByName(`mcp__alpha_${LOADER_TOOL}`);
		if (!loader) throw new Error("expected the child loader");
		await loader.execute("load-for-child", {});
		await child.runToolRegistryMutation(async () => undefined);
		const loadedName = `mcp__alpha_${LOADED_TOOL}`;
		expect(child.getEnabledToolNames()).toContain(loadedName);
		expect(manager.getTools().map(tool => tool.name)).not.toContain(loadedName);

		const reconcile = vi.spyOn(manager, "reconcileBrowserFilter");
		cfgBrowserEnabled.override(child.settings, true);
		await Promise.resolve();
		const pending = reconcile.mock.results.at(-1);
		if (!pending || pending.type !== "return") throw new Error("expected browser reconciliation");
		await pending.value;
		// Let the settings listener enqueue its registry update before draining that queue.
		const tick = Promise.withResolvers<void>();
		setImmediate(tick.resolve);
		await tick.promise;
		await child.runToolRegistryMutation(async () => undefined);
		expect(child.getEnabledToolNames()).toContain(loadedName);
		expect(manager.getTools().map(tool => tool.name)).not.toContain(loadedName);
	}, 20_000);

	it("keeps a child's explicitly supplied same-name tool over the MCP proxy, before and after a reload", async () => {
		await reload("alpha");
		const collidingName = `mcp__alpha_${manyToolName(0)}`;
		const KERNEL_RESULT = "kernel-defined tool ran";
		const kernelTool: CustomTool = {
			name: collidingName,
			label: collidingName,
			description: "Kernel-defined tool sharing an MCP tool's minted name.",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text: KERNEL_RESULT }] }),
		};
		const child = await spawnChild("Follow-2", [kernelTool]);
		const runColliding = async (): Promise<string> => {
			const tool = child.getToolByName(collidingName);
			if (!tool) throw new Error(`${collidingName} missing from the child`);
			const result = await tool.execute("call-colliding", {});
			return result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		};
		expect(await runColliding()).toBe(KERNEL_RESULT);

		// Parent `/mcp reload`: the rebind must not hand the name back to the MCP proxy.
		await reload("alpha");
		expect(await runColliding()).toBe(KERNEL_RESULT);
		// The rest of alpha's proxies still follow the reload.
		expect(child.getEnabledToolNames()).toContain(`mcp__alpha_${manyToolName(1)}`);
	}, 20_000);
});
