import { expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { NativeSurfaces, TspConnection } from "@oh-my-pi/pi-tui/native/index";
import { TempDir } from "@oh-my-pi/pi-utils";
import { FakeTern, ManualClock } from "../../tui/test/native/fake-tern";
import { KeybindingsManager } from "../src/config/keybindings/keybindings";
import { Settings } from "../src/config/settings";
import { BtwThread } from "../src/session/btw-manager";
import { EphemeralConversation } from "../src/session/ephemeral-conversation";
import { SessionManager } from "../src/session/session-manager";
import { BtwConversationPane, type BtwPaneDraft } from "../src/ui/overlays/panels/btw-conversation-pane";
import { keyEvent } from "./helpers/input-harness";

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const TEXT_MIME = Buffer.from("text/plain").toString("base64");

function topic(key: string, cwd: string): BtwThread {
	const conversation = new EphemeralConversation({
		snapshot: () => ({ baseMessages: [] }),
		sideSessionId: key,
		sessionManager: SessionManager.inMemory(cwd),
		async createSession() {
			throw new Error("The pane must not start a model for a draft");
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
	const tern = new FakeTern({ features: ["blobs", "settle", "adopt", "scroll", "send"] });
	const clock = new ManualClock();
	const connecting = TspConnection.connect(tern, { clock });
	tern.pump();
	const connection = (await connecting)!;
	const revision = signal(0);
	let selected: BtwThread | undefined = threads[0];
	const raw: string[] = [];
	const submitted: { key: string | undefined; draft: BtwPaneDraft; mode: string }[] = [];
	const cancelled: string[] = [];
	const errors: unknown[] = [];
	const submission = Promise.withResolvers<void>();
	const pane = new BtwConversationPane({
		cwd: process.cwd(),
		settings: Settings.isolated(),
		rows: () => tern.rows,
		columns: () => tern.columns,
		nativeSupports: kind => (kind === "scroll" ? connection.hasFeature(kind) : connection.supports(kind)),
		writeRaw: data => raw.push(data),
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
			submission.resolve();
			return true;
		},
		newThread() {},
		cancel: key => void cancelled.push(key),
		retry() {},
		dequeue() {},
		editQueued() {},
		delete() {},
		copy() {},
		canPromote: () => false,
		promote() {},
		close() {},
		showError: error => void errors.push(error),
		hideThinking: () => false,
		proseOnlyThinking: () => false,
	});
	const renderer = new NativeSurfaces(pane);
	renderer.start(connection);
	const doc = [...tern.docs.values()][0]!;
	function refresh() {
		tern.pump();
		clock.advance(0);
		tern.pump();
		if (tern.errors.length) throw new Error(tern.errors.join("\n"));
	}
	function packet(status: string, args = "") {
		tern.input({ type: "osc", raw: `\x1b]5522;type=read:status=${status}${args}\x07` });
	}
	return {
		raw,
		submitted,
		submission: submission.promise,
		cancelled,
		errors,
		doc,
		tern,
		refresh,
		pending: () => [...pane.pendingPasteThreads()].map(thread => thread.key),
		draft: () => doc.nodes.get(doc.focus!)?.p.text,
		key(id: string) {
			tern.input({ type: "key", key: keyEvent(id) });
			refresh();
		},
		paste(text: string) {
			tern.input({ type: "paste", paste: { text } });
			refresh();
		},
		announcePaste() {
			packet("OK");
			packet("DATA", `:mime=${TEXT_MIME}`);
			packet("DONE");
			refresh();
		},
		finishPaste(read: number, text: string) {
			const id = `:id=paste-${read}`;
			packet("DATA", `${id}:mime=${TEXT_MIME};${Buffer.from(text).toString("base64")}`);
			packet("DONE", id);
			refresh();
		},
		send(text: string) {
			tern.event({ ev: "send", sf: doc.root, id: doc.focus!, text });
			refresh();
		},
		select(key: string) {
			const button = [...doc.nodes.values()].find(
				({ p }) => p.actions && typeof p.actions === "object" && Reflect.get(p.actions, "click") === "threads",
			);
			if (!button) throw new Error("BTW did not advertise its Threads button");
			tern.event({ ev: "action", sf: doc.root, id: button.id, act: "threads" });
			refresh();
			const picker = [...doc.nodes.values()].find(({ k }) => k === "picker");
			if (!picker) throw new Error("BTW did not open the Threads picker");
			tern.event({ ev: "activate", sf: doc.root, id: picker.id, item: key });
			refresh();
		},
		[Symbol.dispose]() {
			pane.dispose();
			renderer.stop(false);
			connection.close();
			pane.surface.dispose();
		},
	};
}

test("Tern Ctrl+Enter edits the BTW draft and empty-draft scrolling follows the selected thread", async () => {
	const cwd = process.cwd();
	using ui = await mount([topic("first", cwd), topic("second", cwd)]);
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
});

test("a TSP topic switch retains the pending paste at the originating draft's caret", async () => {
	const a = topic("a", process.cwd());
	const b = topic("b", process.cwd());
	using ui = await mount([a, b]);
	ui.paste("left right");
	for (const _ of "right") ui.key("left");
	ui.announcePaste();
	expect(ui.raw.at(-1)).toContain("id=paste-1");
	ui.send("deferred send for A");
	expect(ui.submitted).toEqual([]);
	ui.select("b");
	expect(ui.pending()).toEqual(["a"]);
	ui.paste("B draft");
	ui.finishPaste(1, "pasted ");
	await Promise.resolve();

	expect(ui.pending()).toEqual([]);
	expect(ui.draft()).toBe("B draft");
	expect(a.draft).toBe("left pasted right");
	expect(ui.submitted).toEqual([]);
	ui.select("a");
	expect(ui.draft()).toBe("left pasted right");
});

test("Escape cancels a BTW read before the current conversation's interrupt action", async () => {
	const a = topic("a", process.cwd());
	a.phase = "running";
	using ui = await mount([a]);
	ui.paste("draft");
	ui.announcePaste();
	ui.key("escape");
	expect(ui.cancelled).toEqual(["a"]);
	expect(ui.pending()).toEqual([]);

	ui.finishPaste(1, " stale");
	ui.announcePaste();
	ui.finishPaste(2, " fresh");
	expect(ui.draft()).toBe("draft fresh");
});

test("BTW submits a topic-relative image before the intervening key and Enter", async () => {
	using temp = TempDir.createSync("@omp-btw-paste-");
	const image = temp.join("source.png");
	await Bun.write(image, Buffer.from(PIXEL, "base64"));
	using ui = await mount([topic("image", temp.path())]);
	ui.paste("source.png");
	ui.key("x");
	ui.key("enter");
	expect(ui.submitted).toEqual([]);
	await ui.submission;
	expect(ui.errors).toEqual([]);
	expect(ui.submitted).toEqual([
		{
			key: "image",
			mode: "steer",
			draft: {
				text: `<IMG id="1" path="${image}"/> x`,
				images: [expect.objectContaining({ type: "image", mimeType: "image/png", data: PIXEL })],
				imageLinks: [image],
			},
		},
	]);
});
