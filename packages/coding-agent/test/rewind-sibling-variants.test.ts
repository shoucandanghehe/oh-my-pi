/**
 * The rewind page's sibling column (Right at a fork) follows the branch left behind to its end, past usage
 * records journaled under it after its turn went on.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgBranchSummaryEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useModeHarness } from "./helpers/tcodingagen19";

const h = useModeHarness({ terminal: { columns: 120, rows: 40 }, settingsOverrides: { "git.enabled": false } });
afterEach(() => vi.restoreAllMocks());

async function start() {
	const startupRan = Promise.withResolvers<void>();
	vi.spyOn(h.session, "prewarmModelConnection").mockImplementation(() => startupRan.resolve());
	await h.mode.init({ suppressWelcomeIntro: true });
	await h.mode.renderInitialMessages();
	void h.mode.getUserInput();
	await startupRan.promise;
}

it("shows a sibling's revised answer even when a later usage record hangs off its prompt", async () => {
	const manager = h.session.sessionManager;
	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const fork = manager.appendMessage({ ...createAssistantMessage("first answer"), timestamp: 2 });
	const left = manager.appendMessage({ role: "user", content: "left behind", timestamp: 3 });
	const answerId = manager.appendMessage({ ...createAssistantMessage("original sibling answer"), timestamp: 4 });
	const answer = manager.getEntry(answerId);
	if (answer?.type !== "message") throw new Error("Expected a sibling answer");
	await manager.appendContextRevision([{ ...answer, message: createAssistantMessage("revised sibling answer") }]);
	// A subagent's spend under the prompt it ran for, journaled after the reply: the prompt's newest child.
	const { api, provider, model, usage } = createAssistantMessage("spend");
	manager.appendModelUsage(
		{ purpose: "task", api, provider, model, usage, stopReason: "stop" },
		{ sessionId: manager.getSessionId(), parentId: left },
	);
	manager.branch(fork);
	manager.appendMessage({ role: "user", content: "current", timestamp: 5 });
	manager.appendMessage({ ...createAssistantMessage("current answer"), timestamp: 6 });

	await start();
	await h.mode.showUserMessageSelector();
	await h.term.settle();
	// The picker opens on the newest reply; up to its prompt (`current`), Right slides into its sibling.
	h.term.press("up");
	h.term.press("right");
	await h.term.settle();
	const screen = h.term.screen().join("\n");
	expect(screen).toContain("revised sibling answer");
	expect(screen).not.toContain("original sibling answer");
});

it("reopens on the selected sibling when the summary prompt is cancelled", async () => {
	const manager = h.session.sessionManager;
	const root = manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
	const answer = manager.appendMessage({ ...createAssistantMessage("previous reply"), timestamp: 2 });
	manager.appendMessage({ role: "user", content: "previous followup", timestamp: 3 });
	manager.branch(root);
	manager.appendMessage({ ...createAssistantMessage("active reply"), timestamp: 4 });
	await start();
	cfgBranchSummaryEnabled.set(Settings.instance, true);
	await h.mode.showUserMessageSelector();
	h.term.press("right");
	h.term.press("down");
	h.term.press("enter");
	await h.term.waitFor(rows => rows.some(row => row.includes("No summary")));
	h.term.press("escape");
	await h.term.waitFor(rows => rows.some(row => row.includes("previous reply")));
	const picked = h.term.screen().find(row => row.includes("previous followup"));
	expect(picked).toContain("┆");
	cfgBranchSummaryEnabled.set(Settings.instance, false);
	h.term.press("enter");
	await h.term.waitFor(
		rows => !rows.some(row => row.includes("Rewind")) && rows.some(row => row.includes("previous followup")),
	);
	expect(manager.getLeafId()).toBe(answer);
});

it.each([{ prompt: false }, { prompt: true }])(
	"dismisses the inline picker before a slow /tree switch (summary prompt: $prompt)",
	async ({ prompt }) => {
		const manager = h.session.sessionManager;
		const root = manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
		const answer = manager.appendMessage({ ...createAssistantMessage("other branch"), timestamp: 2 });
		manager.branch(root);
		manager.appendMessage({ ...createAssistantMessage("active branch"), timestamp: 3 });
		await start();
		cfgBranchSummaryEnabled.set(Settings.instance, prompt);
		await h.mode.showTreeSelector();
		await h.term.waitFor(rows => rows.some(row => row.includes("other branch")));
		h.term.press("up");
		const navigate = h.session.navigateTree.bind(h.session);
		const started = Promise.withResolvers<string>();
		const resume = Promise.withResolvers<void>();
		vi.spyOn(h.session, "navigateTree").mockImplementationOnce(async (id, options) => {
			started.resolve(h.term.screen().join("\n"));
			await resume.promise;
			return navigate(id, options);
		});
		h.term.press("enter");
		if (prompt) {
			await h.term.waitFor(rows => rows.some(row => row.includes("No summary")));
			h.term.press("enter");
		}
		const pending = await started.promise;
		resume.resolve();
		await h.term.waitFor(rows => rows.some(row => row.includes("other branch")) && !h.mode.editorAreaDialogOpen());
		expect(manager.getLeafId()).toBe(answer);
		expect(pending).toContain("active branch");
		expect(pending).not.toContain("No summary");
		expect(pending).not.toContain("other branch");
	},
);
