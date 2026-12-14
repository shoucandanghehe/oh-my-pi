import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { recordPredictionAcceptance, recordPredictionOffers } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { getHistoryDbPath, getSessionsDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { assistant, useTempAgentDir, writeJsonl } from "./helpers/session-dirs-3";

describe("omp stats --predictions", () => {
	const dirs = useTempAgentDir("omp-prediction-stats-");
	const cli = path.join(import.meta.dir, "../src/cli.ts");

	async function stats(...args: string[]): Promise<string> {
		const result = await $`${process.execPath} ${cli} stats --predictions ${args}`.cwd(dirs.cwd).quiet().nothrow();
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		return result.text();
	}

	it("reports accepted alternatives divided by all offers across sessions", async () => {
		const offers = recordPredictionOffers("/sessions/first.jsonl", "first", "turn-a", ["Run tests", "Show the diff"]);
		const accepted = offers![1]!;
		recordPredictionAcceptance(accepted);
		recordPredictionAcceptance(accepted);
		recordPredictionOffers("/sessions/second.jsonl", "second", "turn-b", ["Commit it"]);

		expect(await stats()).toContain("33.3% (1 of 3 offered alternatives)");
		expect(JSON.parse(await stats("--json"))).toEqual({ offered: 3, accepted: 1, acceptanceRate: 1 / 3 });
	});

	it("audits a time slice once across forks and joins prediction alternatives to their original turn", async () => {
		const timestamp = "2026-05-01T12:00:00Z";
		const end = "2026-05-02T00:00:00Z";
		const stamp = { timestamp, runtime: { version: "19.6.1" } };
		const header = { type: "session", id: "root", cwd: dirs.cwd, version: 3, timestamp };
		const usage = {
			input: 5,
			output: 1,
			cacheRead: 15,
			cacheWrite: 0,
			totalTokens: 21,
			cost: { input: 1, cacheRead: 1, output: 1, cacheWrite: 0, total: 3 },
		};
		const reply = assistant([{ type: "text", text: "private response" }], { usage });
		const user = {
			type: "message",
			id: "u",
			parentId: null,
			message: { role: "user", content: "private question" },
			timestamp: "2026-04-30T12:00:00Z",
		};
		const main = { ...stamp, type: "message", id: "a", parentId: "u", message: reply };
		const prediction = {
			...stamp,
			type: "model_usage",
			id: "p",
			parentId: "a",
			purpose: "composer-prediction",
			api: reply.api,
			provider: reply.provider,
			model: reply.model,
			stopReason: "stop",
			usage,
		};
		const dir = path.join(getSessionsDir(), "--project--");
		const file = await writeJsonl(path.join(dir, "root.jsonl"), [
			header,
			user,
			main,
			prediction,
			{ ...prediction, id: "retry", stopReason: "aborted" },
			{ ...main, id: "late", timestamp: end },
		]);
		await writeJsonl(path.join(dir, "clone.jsonl"), [
			{ ...header, id: "clone", inheritedThroughEntryId: "p" },
			user,
			main,
			prediction,
		]);
		await writeJsonl(path.join(dir, "root", "Scout.jsonl"), [
			{ ...header, id: "child" },
			{ ...main, id: "sub" },
		]);
		const ids = recordPredictionOffers(file, "root", "a", ["private first", "private second"])!;
		recordPredictionAcceptance(ids[1]!);
		recordPredictionOffers(file, "other", "a", ["unrelated"]);
		const result = await $`${process.execPath} ${cli} stats audit --since ${timestamp} --until ${end} --json`
			.cwd(dirs.cwd)
			.quiet();
		expect(result.text()).not.toContain("private");
		expect(result.json()).toMatchObject({
			main: { requests: 1, cost: 3, peakContext: 20 },
			subagent: { requests: 1, cost: 3 },
			turns: { count: 1, cost: { p50: 9 } },
			predictions: [
				{
					version: "19.6.1",
					requests: 2,
					aborted: 1,
					cacheRate: 0.75,
					offered: 2,
					accepted: 1,
					acceptanceRate: 0.5,
					costPerOffer: 3,
					costPerAcceptance: 6,
				},
			],
		});
	});

	it("reports no observations without creating a history database", async () => {
		expect(await stats()).toContain("No composer predictions recorded");
		expect(await Bun.file(getHistoryDbPath(dirs.dir)).exists()).toBe(false);
	});

	it("reports an undefined rate for legacy history without prediction tables", async () => {
		using db = new Database(getHistoryDbPath(dirs.dir));
		db.run("CREATE TABLE history(prompt TEXT); INSERT INTO history VALUES ('An ordinary prompt');");
		expect(JSON.parse(await stats("--json"))).toEqual({ offered: 0, accepted: 0, acceptanceRate: null });
	});
});
