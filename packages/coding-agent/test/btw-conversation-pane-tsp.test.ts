import { expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { NativeSurfaces, TspConnection } from "@oh-my-pi/pi-tui/native/index";
import { FakeTern, ManualClock } from "../../tui/test/native/fake-tern";
import { KeybindingsManager } from "../src/config/keybindings/keybindings";
import { BtwThread } from "../src/session/btw-manager";
import { EphemeralConversation } from "../src/session/ephemeral-conversation";
import { SessionManager } from "../src/session/session-manager";
import { BtwConversationPane, type BtwPaneDraft } from "../src/ui/overlays/panels/btw-conversation-pane";
import { keyEvent } from "./helpers/input-harness";

function topic(key: string, cwd: string): BtwThread {
	const conversation = new EphemeralConversation({
		snapshotBaseMessages: () => [],
		checkpoint: { sideSessionId: key, turns: [] },
		sideSessionId: key,
		sessionManager: SessionManager.inMemory(cwd),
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

async function mount(cwd: string, threads: readonly BtwThread[]) {
	const tern = new FakeTern();
	const clock = new ManualClock();
	const connecting = TspConnection.connect(tern, { clock });
	tern.pump();
	const connection = (await connecting)!;
	const revision = signal(0);
	let selected: BtwThread | undefined = threads[0];
	const submitted: { key: string | undefined; draft: BtwPaneDraft; mode: string }[] = [];
	const pane = new BtwConversationPane({
		cwd,
		rows: () => tern.rows,
		columns: () => tern.columns,
		nativeSupports: kind => (kind === "scroll" ? connection.hasFeature(kind) : connection.supports(kind)),
		keybindings: new KeybindingsManager(),
		revision,
		threads: () => threads,
		selected: () => selected,
		select(key) {
			selected = threads.find(thread => thread.key === key);
			revision.update(n => n + 1);
			pane.syncDraft();
		},
		loadPresentation() {},
		setDraft(key, draft) {
			const thread = threads.find(thread => thread.key === key)!;
			thread.draft = draft.text;
			thread.draftImages = draft.images;
			thread.draftImageLinks = draft.imageLinks;
		},
		persistDraft() {},
		submit(key, draft, mode) {
			submitted.push({ key, draft, mode });
			return true;
		},
		newThread() {},
		cancel() {},
		dequeue() {},
		editQueued() {},
		delete() {},
		copy() {},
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
	return {
		submitted,
		doc,
		tern,
		refresh,
		draft: () => doc.nodes.get(doc.focus!)?.p.text,
		key(id: string) {
			tern.input({ type: "key", key: keyEvent(id) });
			refresh();
		},
		paste(text: string) {
			tern.input({ type: "paste", paste: { text } });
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

test("Tern Ctrl+Enter edits the BTW draft and empty-draft scrolling follows the selected thread", async () => {
	const cwd = process.cwd();
	const ui = await mount(cwd, [topic("first", cwd), topic("second", cwd)]);
	try {
		ui.paste("first");
		ui.key("ctrl+enter");
		ui.paste("second");
		expect(ui.submitted).toEqual([]);
		expect(ui.draft()).toBe("first\nsecond");
		ui.key("pageUp");
		expect(ui.doc.scrolls).toEqual([]);
		ui.key("enter");
		expect(ui.submitted.map(({ draft }) => draft.text)).toEqual(["first\nsecond"]);
		const transcript = [...ui.doc.nodes.values()].find(node => node.p.role === "omp.btw.transcript")!;
		ui.key("pageUp");
		ui.key("home");
		expect(ui.doc.scrolls).toEqual([
			[transcript.id, "page-up"],
			[transcript.id, "start"],
		]);
		ui.key("tab");
		ui.key("end");
		expect(ui.doc.scrolls[2]).toEqual([transcript.id, "end"]);
		ui.tern.event({ ev: "features", features: [] });
		ui.refresh();
		ui.key("pageDown");
		expect(ui.doc.scrolls).toHaveLength(3);
		expect(JSON.stringify(ui.doc.shape("dock"))).toContain("does not support keyboard transcript scrolling");
	} finally {
		ui.close();
	}
});
