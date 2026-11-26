import { errorMessage } from "@oh-my-pi/pi-utils";
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSession } from "../session/agent-session";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import { clearApprovalGrants } from "../tools/approval-cache";
import { VibeSessionRegistry } from "../vibe/runtime";
import { clearSubmittedText } from "./helpers/draft";
import { shutdownHandlerTui } from "./builtin-lifecycle";
import { commandConsumed, usage } from "./helpers/parse";
import type { SlashCommandSpec } from "./types";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { signal } from "@oh-my-pi/pi-tui";
import type { InteractiveModeContext } from "../modes/types";
import { formatCoarseDuration } from "../modes/view-model/chrome/format";
import type { PauseWorkStatus } from "../modes/view-model/overlays/pause-screen";
import { presentFullscreen } from "../ui/apps/fullscreen";
import { PAUSE_SHEET, PauseScreen } from "../ui/overlays/panels/pause-screen";

/** Advisors with review work they can still run (not parked, yielded, or quota-paused). */
function advisorUnsettledCount(session: AgentSessionHandle): number {
	return session
		.getAdvisorStatusOverview()
		.advisors.filter(advisor => advisor.backlog > 0 && !advisor.isPaused && !advisor.yielded).length;
}

function turnIsUnsettled(session: AgentSessionHandle): boolean {
	return !session.agent.isPaused && !VibeSessionRegistry.global().isBlockedOnPausedWorkers(session);
}

/**
 * Outstanding work for the `/pause` screen. A subagent counts as a turn only
 * while it is live and neither parked nor waiting solely on pause-gated vibe
 * workers. Its task job is deduplicated against that same live set, so a
 * pre-live or stale `running` ref still counts through its job. Advisors of the
 * root and every live subagent count.
 */
function pauseWorkStatus(root: AgentSession): PauseWorkStatus {
	const registry = AgentRegistry.global();
	const liveSubagents = registry.list().filter(ref => ref.kind === "sub" && registry.isRunning(ref));
	const liveSubagentIds = new Set(liveSubagents.map(ref => ref.id));
	let unsettledTurns = Number(root.isStreaming && turnIsUnsettled(root)) + advisorUnsettledCount(root);
	for (const ref of liveSubagents) {
		if (!ref.session) continue;
		if (turnIsUnsettled(ref.session)) unsettledTurns++;
		unsettledTurns += advisorUnsettledCount(ref.session);
	}
	const unfinishedJobs =
		root
			.getAsyncJobTree({ recentLimit: 0 })
			?.running.filter(job => job.type !== "task" || job.agentId === undefined || !liveSubagentIds.has(job.agentId))
			.length ?? 0;
	return { unsettledTurns, unfinishedJobs };
}

/** How often the pause screen re-reads outstanding work. */
const PAUSE_WORK_POLL_MS = 1_000;

/** An unsuccessful paused exit returns to the sheet without releasing the model barrier. */
async function runPauseScreen(ctx: InteractiveModeContext): Promise<void> {
	if (!agentPauseGate.pause()) return;
	let exited = false;
	let unsubscribe: (() => void) | undefined;
	let timer: Timer | undefined;
	try {
		const startedAt = Date.now();
		const work = signal(pauseWorkStatus(ctx.session), {
			equals: (a, b) => a.unsettledTurns === b.unsettledTurns && a.unfinishedJobs === b.unfinishedJobs,
		});
		const ready = signal(agentPauseGate.ready);
		const update = () => {
			ready.set(agentPauseGate.ready);
			if (!ctx.session.isDisposed) work.set(pauseWorkStatus(ctx.session));
		};
		unsubscribe = agentPauseGate.onWaitersChange(update);
		timer = setInterval(update, PAUSE_WORK_POLL_MS);
		while (!ctx.session.isDisposed) {
			const closed = Promise.withResolvers<"resume" | "exit">();
			const action = await presentFullscreen(ctx.shell, () => ({
				view: () =>
					PauseScreen({
						sessionName: ctx.sessionName,
						since: () => startedAt,
						work,
						ready,
						onResume: () => closed.resolve("resume"),
						onExit: () => {
							if (agentPauseGate.ready) closed.resolve("exit");
						},
					}),
				sheet: PAUSE_SHEET,
				done: closed.promise,
			}));
			if (action === "resume") break;
			try {
				exited = await ctx.shutdownWhilePaused();
				if (exited) break;
			} catch (error) {
				ctx.showError(errorMessage(error));
				if (!ctx.session.isDisposed) continue;
				break;
			}
		}
	} finally {
		clearInterval(timer);
		unsubscribe?.();
		const heldMs = agentPauseGate.resume();
		if (!exited && !ctx.session.isDisposed && heldMs !== undefined) {
			ctx.showStatus(`Resumed after ${formatCoarseDuration(heldMs)} — agents are running again.`);
		}
	}
}

export const BUILTIN_CONTROL_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "force",
		icon: "hammer",
		description: "Force next turn to use a specific tool",
		aliases: ["force:"],
		inlineHint: "<tool-name> [prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const count = runtime.ctx.session.getActiveToolNames().length;
			return count === 0 ? "Force: no active tools" : `Force: ${count} active tools`;
		},
		handle: async (command, runtime) => {
			const spaceIdx = command.args.indexOf(" ");
			const toolName = spaceIdx === -1 ? command.args : command.args.slice(0, spaceIdx);
			const prompt = spaceIdx === -1 ? "" : command.args.slice(spaceIdx + 1).trim();
			if (!toolName) return usage("Usage: /force:<tool-name> [prompt]", runtime);
			try {
				runtime.session.setForcedToolChoice(toolName);
			} catch (err) {
				return usage(errorMessage(err), runtime);
			}
			await runtime.output(`Next turn forced to use ${toolName}.`);
			return prompt ? { prompt } : commandConsumed();
		},
		handleTui: (command, runtime) => {
			const spaceIdx = command.args.indexOf(" ");
			const toolName = spaceIdx === -1 ? command.args : command.args.slice(0, spaceIdx);
			const prompt = spaceIdx === -1 ? "" : command.args.slice(spaceIdx + 1).trim();

			if (!toolName) {
				runtime.ctx.showError("Usage: /force:<tool-name> [prompt]");
				clearSubmittedText(runtime);
				return;
			}

			try {
				runtime.ctx.session.setForcedToolChoice(toolName);
				runtime.ctx.showStatus(`Next turn forced to use ${toolName}.`);
			} catch (error) {
				runtime.ctx.showError(errorMessage(error));
				clearSubmittedText(runtime);
				return;
			}

			clearSubmittedText(runtime);

			// If a prompt was provided, pass it through as input
			if (prompt) return { prompt };
		},
	},
	{
		name: "live",
		icon: "voice",
		description: "Start realtime voice mode (Codex or Stencil Cloud)",
		handleTui: async (_command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.handleLiveCommand();
		},
	},
	{
		name: "record",
		icon: "export",
		description: "Start or stop recording this screen to a replayable file (omp play)",
		handleTui: async (_command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.toggleRecording();
		},
	},
	{
		name: "pause",
		icon: "pause",
		description: "Hold agents before the next model call; resume here or exit when ready",
		handleTui: async (_command, runtime) => {
			clearSubmittedText(runtime);
			await runPauseScreen(runtime.ctx);
		},
	},
	{
		name: "continue",
		description: "Continue agents after resuming a session that exited paused",
		handleTui: async (_command, runtime) => {
			clearSubmittedText(runtime);
			const { ctx } = runtime;
			if (!ctx.session.hasPausedAgents()) {
				ctx.showStatus("Nothing to continue — this session did not exit paused.");
				return;
			}
			try {
				const result = await ctx.session.continuePausedAgents(ctx.getPausedExitParticipants?.());
				const detail = result.skipped.length ? ` (${result.skipped.join("; ")})` : "";
				if (!result.complete) {
					ctx.showError(`Continue incomplete${detail}`);
				} else if (result.continued === 0) {
					ctx.showStatus(`Pause cleared${detail}`);
				} else {
					ctx.showStatus(`Continued ${result.continued} ${result.continued === 1 ? "agent" : "agents"}${detail}`);
				}
			} catch (error) {
				ctx.showError(errorMessage(error));
			}
		},
	},
	{
		name: "forget-approvals",
		icon: "trash",
		description: "Forget every file and folder approval Ask and remember has recorded",
		handle: async (_command, runtime) => {
			clearApprovalGrants(runtime.settings.getAgentDir());
			await runtime.output("Remembered approvals forgotten; the next read or write asks again.");
			return commandConsumed();
		},
	},
	{
		name: "quit",
		aliases: ["q"],
		icon: "power",
		description: "Quit the application",
		handleTui: shutdownHandlerTui,
	},
];
