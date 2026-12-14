import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { assistant, useTempAgentDir, writeJsonl } from "./helpers/session-dirs-3";
import * as statsCli from "../src/cli/stats-cli";
import Stats from "../src/commands/stats";
import * as themeService from "../src/ui/theme/service";
import { parseStatsDashboardArgs } from "../src/slash-commands/helpers/stats-dashboard";

const TEST_CONFIG = { bin: "omp", version: "0.0.0-test", commands: new Map() };

afterEach(() => {
	vi.restoreAllMocks();
});

describe("stats audit", () => {
	const dirs = useTempAgentDir("omp-audit-");
	const cli = path.join(import.meta.dir, "../src/cli.ts");

	it("charges only silent notification re-waits and separates mixed wakes, visible replies and exact retries", async () => {
		const timestamp = "2026-05-01T12:00:00Z";
		const entries: object[] = [{ type: "session", id: "root", cwd: dirs.cwd, version: 3, timestamp }];
		function push(entry: object) {
			entries.push({ timestamp, id: `${entries.length}`, parentId: `${entries.length - 1}`, ...entry });
		}
		function call(name: string, details: object, text = "") {
			const id = `call-${entries.length}`;
			const block: ToolCall = { type: "toolCall", name, id, arguments: { i: id } };
			const message = assistant([block], { duration: 200, stopReason: "toolUse" });
			if (text) message.content.unshift({ type: "text", text });
			push({ type: "message", message });
			push({
				type: "message",
				message: { role: "toolResult", toolName: name, toolCallId: id, content: [], details },
			});
		}
		const notify = { type: "custom_message", customType: "async-notify", content: "output", display: true };
		push({ type: "message", message: { role: "user", content: "run" } });
		call("wait", { interrupted: true });
		push(notify);
		call("wait", { interrupted: true });
		push(notify);
		call("wait", { interrupted: true }, "Stage one completed.");
		push(notify);
		push({ ...notify, customType: "async-result" });
		call("wait", { elapsed: true, jobs: [] });
		call("edit", { status: "partial" });
		call("edit", { status: "success" });
		await writeJsonl(path.join(getSessionsDir(), "--project--", "main.jsonl"), entries);
		const result =
			await $`${process.execPath} ${cli} stats audit --since ${timestamp} --until 2026-05-02T00:00:00Z --json`
				.cwd(dirs.cwd)
				.quiet();
		expect(result.json()).toMatchObject({
			waits: { interrupted: 3, elapsed: 1, notifyOnly: 2, silentRepeats: 1, modelMs: 200 },
			tools: expect.arrayContaining([
				expect.objectContaining({ name: "edit", failed: 0, partial: 1, retries: 1, recovered: 1 }),
			]),
		});
	});
});

describe("stats dashboard host arguments", () => {
	it("forwards the real omp stats flags to the dashboard runner", async () => {
		vi.spyOn(themeService, "initTheme").mockImplementation(() => {});
		const runStatsCommand = vi.spyOn(statsCli, "runStatsCommand").mockResolvedValue();
		const command = new Stats(["--host", "::", "--port", "3850"], TEST_CONFIG);

		await command.run();

		expect(runStatsCommand).toHaveBeenCalledWith({
			port: 3850,
			host: "::",
			json: false,
			summary: false,
		});
	});

	it("keeps the slash command loopback-only unless a host is requested", () => {
		expect(parseStatsDashboardArgs("")).toEqual({ port: 3847, host: "127.0.0.1" });
		expect(parseStatsDashboardArgs("--host 0.0.0.0")).toEqual({ port: 3847, host: "0.0.0.0" });
	});
});
