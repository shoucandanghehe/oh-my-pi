import { expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { NativeSurfaces, TspConnection } from "@oh-my-pi/pi-tui/native/index";
import { FakeTern, ManualClock } from "../../tui/test/native/fake-tern";
import { KeybindingsManager } from "../src/config/keybindings/keybindings";
import { Settings } from "../src/config/settings";
import { BtwThread } from "../src/session/btw-manager";
import { EphemeralConversation, type EphemeralConversationTurn } from "../src/session/ephemeral-conversation";
import { SessionManager } from "../src/session/session-manager";
import { BtwConversationPane } from "../src/ui/overlays/panels/btw-conversation-pane";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { keyEvent } from "./helpers/input-harness";

function topic(key: string, turns: readonly EphemeralConversationTurn[] = []): BtwThread {
	const conversation = new EphemeralConversation({
		snapshot: () => ({ baseMessages: [] }),
		checkpoint: { sideSessionId: key, turns },
		sideSessionId: key,
		sessionManager: SessionManager.inMemory(process.cwd()),
		async createSession() {
			throw new Error("This test only uses the persisted topic transcript");
		},
	});
	conversation.freeze();
	return new BtwThread({
		key,
		title: key,
		createdAt: 0,
		anchorLeafId: "anchor",
		model: { provider: "anthropic", id: "mock" },
		conversation,
	});
}

async function mount(threads: readonly BtwThread[]) {
	const tern = new FakeTern();
	const clock = new ManualClock();
	const connecting = TspConnection.connect(tern, { clock });
	tern.pump();
	const connection = (await connecting)!;
	const selected = signal<BtwThread | undefined>(threads[0]);
	const retried: string[] = [];
	const copied: string[] = [];
	const pane = new BtwConversationPane({
		cwd: process.cwd(),
		settings: Settings.isolated(),
		rows: () => tern.rows,
		columns: () => tern.columns,
		nativeSupports: kind => connection.supports(kind),
		keybindings: new KeybindingsManager(),
		revision: () => 0,
		threads: () => threads,
		selected,
		loadPresentation() {},
		select(key) {
			selected.set(threads.find(thread => thread.key === key));
			pane.syncDraft();
		},
		setDraft(key, draft) {
			const thread = threads.find(thread => thread.key === key)!;
			thread.draft = draft.text;
			thread.draftImages = draft.images;
			thread.draftImageLinks = draft.imageLinks;
		},
		persistDraft() {},
		submit: () => true,
		newThread() {},
		cancel() {},
		retry: key => void retried.push(key),
		dequeue() {},
		editQueued() {},
		delete() {},
		copy() {},
		copyText: async text => void copied.push(text),
		canPromote: () => false,
		promote() {},
		close() {},
		showError(error) {
			throw error;
		},
		hideThinking: () => false,
		proseOnlyThinking: () => false,
	});
	const renderer = new NativeSurfaces(pane);
	renderer.start(connection);
	const doc = [...tern.docs.values()][0]!;
	function refresh(): void {
		tern.pump();
		clock.advance(0);
		tern.pump();
	}
	const action = (act: string) =>
		[...doc.nodes.values()].find(
			({ p }) => p.actions && typeof p.actions === "object" && Reflect.get(p.actions, "click") === act,
		);
	return {
		retried,
		copied,
		draft: () => doc.nodes.get(doc.focus!)?.p.text,
		doc,
		tern,
		action,
		select(thread: BtwThread) {
			selected.set(thread);
			pane.syncDraft();
			refresh();
		},
		key(id: string) {
			tern.input({ type: "key", key: keyEvent(id) });
			refresh();
		},
		act(act: string) {
			const node = action(act);
			if (!node) throw new Error(`No native action for ${act}`);
			tern.event({ ev: "action", sf: doc.root, id: node.id, act });
			refresh();
		},
		close() {
			pane.dispose();
			renderer.stop(false);
			connection.close();
			pane.surface.dispose();
		},
	};
}

test("BTW transcript copies individual prompts, answers and errors and retries the selected topic", async () => {
	const answer = "A first answer";
	const failure = "Provider temporarily unavailable";
	const thread = topic("failed topic", [
		{ input: "A first question", timestamp: 1, replyText: answer, assistantMessage: createAssistantMessage(answer) },
		{
			input: "A second question",
			timestamp: 2,
			replyText: "",
			assistantMessage: { ...createAssistantMessage(""), stopReason: "error", errorMessage: failure },
		},
	]);
	thread.phase = "error";
	thread.error = failure;
	const other = topic("other topic");
	const ui = await mount([thread, other]);
	try {
		expect(ui.action("edit-turn")).toBeUndefined();
		expect(ui.action("switch-model")).toBeUndefined();
		ui.act("copy-message");
		ui.act("copy-answer");
		ui.act("copy-error");
		ui.act("retry");
		ui.select(other);
		expect(ui.action("retry")).toBeUndefined();
		ui.key("f5");
		expect(ui.copied).toEqual(["A first question", answer, failure]);
		expect(ui.retried).toEqual(["failed topic", "other topic"]);
	} finally {
		ui.close();
	}
});

test("an interrupted BTW reply has no per-message Copy answer action", async () => {
	const thread = topic("stopped", [
		{
			input: "Question",
			timestamp: 1,
			replyText: "Incomplete text",
			assistantMessage: { ...createAssistantMessage("Incomplete text"), stopReason: "aborted" },
		},
	]);
	const ui = await mount([thread]);
	try {
		expect(JSON.stringify(ui.doc.shape("main"))).toContain("Incomplete text");
		expect(ui.action("copy-answer")).toBeUndefined();
	} finally {
		ui.close();
	}
});

test("BTW displays the saved rich prompt and copies its readable text", async () => {
	const thread = topic("rich prompt");
	thread.conversation.sessionManager.appendMessage({
		role: "user",
		content: "Different provider projection",
		richText: ["Inspect ", { type: "paste", n: 1, wrapped: true, content: "saved attachment text" }],
		timestamp: 1,
	});
	const ui = await mount([thread]);
	try {
		const markdown = [...ui.doc.nodes.values()].find(node => node.k === "md");
		expect(markdown?.p.text).toStartWith("Inspect ");
		expect(markdown?.p.marks).toEqual([expect.objectContaining({ from: 8 })]);
		expect(markdown?.p.text).not.toContain("saved attachment text");
		ui.act("copy-message");
		expect(ui.copied).toEqual(["Inspect saved attachment text"]);
	} finally {
		ui.close();
	}
});

test("the native BTW thread picker searches titles and restores the selected draft", async () => {
	const a = topic("alpha");
	const b = topic("beta");
	b.phase = "error";
	b.draft = "Saved question";
	const ui = await mount([a, b]);
	try {
		ui.act("threads");
		const picker = () => [...ui.doc.nodes.values()].find(node => node.k === "picker")!;
		expect(picker().p.current).toEqual(["alpha"]);
		expect(picker().p.items).toContainEqual({ id: "beta", label: "beta", detail: "Error · Draft" });
		for (const key of "beta") ui.key(key);
		expect(picker().p.query).toBe("beta");
		expect(picker().p.order).toEqual(["beta"]);
		ui.key("enter");
		expect(ui.draft()).toBe("Saved question");
	} finally {
		ui.close();
	}
});

test("closing the BTW pane keeps saved attachments without a visible chip", async () => {
	const first = topic("image only");
	const image = { type: "image", mimeType: "image/png", data: "eA==" } as const;
	first.draftImages = [image];
	const second = topic("link only");
	second.draftImageLinks = ["saved-screenshot.png"];
	const ui = await mount([first, second]);
	try {
		ui.key("tab");
		expect(JSON.stringify(ui.doc.shape("dock"))).toContain("BTW · link only");
	} finally {
		ui.close();
	}
	expect(first.draftImages).toEqual([image]);
	expect(second.draftImageLinks).toEqual(["saved-screenshot.png"]);
});
