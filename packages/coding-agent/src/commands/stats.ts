/**
 * View usage statistics, audit local sessions or report composer prediction acceptance.
 */

import { formatPercent } from "@oh-my-pi/pi-utils";
import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { statsHelp as commandHelp } from "../cli/command-help";
import { runStatsAudit } from "../cli/stats-audit";
import type { StatsCommandArgs } from "../cli/stats-cli";
import * as statsCli from "../cli/stats-cli";
import { readPredictionCounts } from "../session/session-index";
import { resolveWindow, type TimeWindow } from "../session/time-window";
import { ToolError } from "../tools/tool-errors";
import { initTheme } from "../ui/theme/service";

export default class Stats extends Command {
	static description = commandHelp.description;
	static args = {
		action: Args.string({ description: "audit: inspect local runtime costs and tool activity", options: ["audit"] }),
	};
	static flags = {
		since: Flags.string({ description: "Audit start (inclusive): age or ISO date/time; default 7d" }),
		until: Flags.string({ description: "Audit end (exclusive): age or ISO date/time; default now" }),
		port: Flags.integer({ char: "p", description: "Port for the dashboard server", default: 3847 }),
		host: Flags.string({ description: "Host to bind", default: "127.0.0.1" }),
		json: Flags.boolean({ char: "j", description: "Output stats as JSON", default: false }),
		summary: Flags.boolean({ char: "s", description: "Print summary to console", default: false }),
		predictions: Flags.boolean({ description: "Report acceptance across logged composer prediction alternatives" }),
	};

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Stats);
		if (args.action === "audit") {
			if (flags.predictions || flags.summary)
				throw new CliUsageError("Use stats audit with --since, --until or --json.");
			let window: TimeWindow;
			try {
				window = resolveWindow({ since: flags.since ?? "7d", until: flags.until ?? "0m" }, "stats audit")!;
			} catch (error) {
				if (error instanceof ToolError) throw new CliUsageError(error.message);
				throw error;
			}
			await runStatsAudit(window, flags.json);
			return;
		}
		if (flags.since !== undefined || flags.until !== undefined)
			throw new CliUsageError("Use --since and --until with stats audit.");
		if (flags.predictions) {
			const { offered, accepted } = readPredictionCounts();
			const acceptanceRate = offered === 0 ? null : accepted / offered;
			if (flags.json) {
				console.log(JSON.stringify({ offered, accepted, acceptanceRate }));
			} else if (acceptanceRate === null) {
				console.log("No composer predictions recorded.");
			} else {
				console.log(
					`Composer prediction acceptance: ${formatPercent(acceptanceRate)} (${accepted} of ${offered} offered alternatives)`,
				);
			}
			return;
		}

		const cmd: StatsCommandArgs = {
			port: flags.port,
			host: flags.host ?? "127.0.0.1",
			json: flags.json,
			summary: flags.summary,
		};

		initTheme();
		await statsCli.runStatsCommand(cmd);
	}
}
