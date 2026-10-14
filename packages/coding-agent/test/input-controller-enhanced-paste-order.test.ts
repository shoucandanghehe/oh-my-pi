import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { Shell } from "@oh-my-pi/pi-coding-agent/ui/shell/shell";
import { createSurface } from "@oh-my-pi/pi-tui";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { Composer } from "../src/ui/composer/composer";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { nativeShell } from "./helpers/native-shell";

const TEXT_MIME = Buffer.from("text/plain").toString("base64");
let shell: Shell | undefined;

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(async () => {
	await shell?.stop();
	shell?.surface.dispose();
	shell = undefined;
	resetSettingsForTest();
});

function packet(status: string, data = ""): string {
	return `\x1b]5522;type=read:status=${status}${data}\x1b\\`;
}

function listing(mime = TEXT_MIME): string {
	return packet("OK") + packet("DATA", `:mime=${mime}`) + packet("DONE");
}

function delivery(text: string, read = 1, mime = TEXT_MIME): string {
	const id = `:id=paste-${read}`;
	return packet("DATA", `${id}:mime=${mime};${Buffer.from(text).toString("base64")}`) + packet("DONE", id);
}

function context() {
	const ctx = createInteractiveModeContext();
	Object.defineProperty(ctx.session, "sessionId", { get: () => ctx.sessionManager.getSessionId() });
	ctx.interceptInput = handler => ctx.shell.interceptInput(handler);
	ctx.addGlobalKeyHandler = handler => ctx.shell.addGlobalKeyHandler(handler);
	ctx.shell.setHome(ctx.composer.field);
	return ctx;
}

async function setup(readText = async () => "") {
	const ctx = context();
	let interrupts = 0;
	ctx.hasActiveBtw = () => true;
	ctx.handleBtwEscape = () => {
		interrupts++;
		return true;
	};
	ctx.clearEditor = () => {
		interrupts++;
		ctx.composer.clearDraft();
	};
	shell = ctx.shell;
	const term = memoryTerminal({ columns: 100, rows: 30 });
	await shell.start({ theme: currentTheme, driver: term.options, native: false, screen: () => "fullscreen" });
	const controller = new InputController(ctx, { readImage: async () => null, readText });
	controller.setupKeyHandlers();
	return { term, ctx, controller, interrupts: () => interrupts };
}

describe("enhanced paste through the real input decoder", () => {
	it("inserts the clipboard text before fragmented IME input and later keys", async () => {
		const { term, ctx } = await setup();
		term.feed("prefix " + packet("OK"));
		term.feed("\x1b[0;;20013:");
		term.feed("25991ua" + packet("DATA", `:mime=${TEXT_MIME}`) + packet("DONE"));
		term.feed("b" + delivery("paste ") + "c");
		expect(ctx.composer.text()).toBe("prefix paste 中文abc");
	});

	it("keeps keys between two clipboard reservations even when the first read fails", async () => {
		const { term, ctx } = await setup();
		term.feed(listing() + "a" + listing() + "b");
		expect(ctx.composer.text()).toBe("");
		term.feed(packet("EPERM", ":id=paste-1"));
		expect(ctx.composer.text()).toBe("a");
		await Promise.resolve();
		term.feed("c" + delivery("paste ", 2));
		expect(ctx.composer.text()).toBe("apaste bc");
	});

	it.each(["\x1b[27u", "\x03"])("cancels a read on interrupt and discards its late reply (%p)", async key => {
		const { term, ctx, interrupts } = await setup();
		term.feed(listing() + key + listing() + "x");
		expect(interrupts()).toBe(1);
		expect(ctx.composer.text()).toBe("");
		term.feed(delivery("discarded "));
		term.feed(delivery("next ", 2));
		expect(ctx.composer.text()).toBe("next x");
	});

	it("keeps an in-flight Main paste, keys and Enter on Main when a split takes focus", async () => {
		const { term, ctx, controller } = await setup();
		const workspace = ctx.shell.host!.ansiWorkspace!;
		const side = new Composer();
		const submitted: string[] = [];
		ctx.composer.onSubmit = text => submitted.push(text);
		term.feed("main " + listing() + "!\r");
		expect(
			workspace.open("side", () => {
				const surface = createSurface(() => ({ dock: side.node }));
				surface.focus(side.field);
				return { surface };
			}),
		).toBe(true);
		controller.enableEnhancedPaste();
		await ctx.shell.nextFrame();
		term.feed("side" + delivery("paste"));
		expect(submitted).toEqual(["main paste!"]);
		expect(side.text()).toBe("side");
		expect(workspace.active()).toBe("side");
		term.feed(listing() + delivery("not Main", 2));
		expect(ctx.composer.text()).toBe("");
	});

	it("routes late HTML to the originating field, never the newly focused editor", async () => {
		const { term, ctx } = await setup();
		const other = new Composer();
		ctx.shell.dock.slot("ask").set(() => other.node);
		const mime = Buffer.from("text/html").toString("base64");
		term.feed(listing(mime) + "!");
		ctx.shell.focus(other.field);
		term.feed("other" + delivery("<p>paste</p>", 1, mime));
		await ctx.shell.nextFrame();
		expect(ctx.composer.text()).toBe("paste!");
		expect(other.text()).toBe("other");
		expect(ctx.shell.focused()).toBe(other.field);
	});

	it("keeps a queued smart paste on Main even if a dialog takes focus before the read starts", async () => {
		const { ctx, term } = await setup(async () => "clipboard");
		const other = new Composer();
		ctx.shell.dock.slot("ask").set(() => other.node);
		term.feed(listing() + "\x16");
		ctx.shell.focus(other.field);
		term.feed(delivery("first "));
		await ctx.shell.nextFrame();
		expect(ctx.composer.text()).toBe("first clipboard");
		expect(other.text()).toBe("");
	});

	it("delivers a delayed paste to a still-mounted secondary editor after returning to Main", async () => {
		const { term, ctx } = await setup();
		const other = new Composer();
		ctx.shell.dock.slot("ask").set(() => other.node);
		ctx.shell.focus(other.field);
		term.feed(listing() + "!");
		ctx.shell.focus(ctx.composer.field);
		term.feed("main" + delivery("other"));
		expect(ctx.composer.text()).toBe("main");
		expect(other.text()).toBe("other!");
	});

	it("warns instead of pasting into Main after the destination editor is closed", async () => {
		const { term, ctx } = await setup();
		const other = new Composer();
		const slot = ctx.shell.dock.slot("ask");
		slot.set(() => other.node);
		ctx.shell.focus(other.field);
		term.feed(listing() + "!");
		slot.clear();
		ctx.shell.focus(ctx.composer.field);
		term.feed(delivery("closed"));
		expect(ctx.composer.text()).toBe("");
		expect(ctx.showWarning).toHaveBeenCalledTimes(1);
	});

	it("does not submit a replacement session's draft when an old attachment settles", async () => {
		const { term, ctx } = await setup();
		const submitted: string[] = [];
		ctx.composer.onSubmit = text => submitted.push(text);
		const mime = Buffer.from("image/png").toString("base64");
		term.feed("draft" + listing(mime) + "\r");
		const attached = ctx.composer.whenAttached();
		await ctx.sessionManager.newSession();
		term.feed(delivery("discarded", 1, mime));
		await attached;
		expect(submitted).toEqual([]);
		expect(ctx.composer.text()).toBe("draft");
		expect(ctx.composer.pendingImages).toEqual([]);
	});

	it("does not replay a paste or its queued Enter into a replacement session using the same editor", async () => {
		const { term, ctx } = await setup();
		const submitted: string[] = [];
		ctx.composer.onSubmit = text => submitted.push(text);
		term.feed(listing() + "!\r");
		await ctx.sessionManager.newSession();
		ctx.composer.setText("replacement");
		term.feed(" new" + delivery("old"));
		expect(submitted).toEqual([]);
		expect(ctx.composer.text()).toBe("replacement new");
		expect(ctx.showWarning).toHaveBeenCalledTimes(1);
	});

	it("does not replay an addressed send after switching branches while its paste is pending", async () => {
		const ctx = context();
		await using ui = await nativeShell(ctx.shell);
		new InputController(ctx).setupKeyHandlers();
		const submitted: string[] = [];
		ctx.composer.onSubmit = text => submitted.push(text);
		const fork = ctx.sessionManager.appendCustomEntry("root");
		ctx.sessionManager.appendCustomEntry("original");
		ui.type(listing());
		ui.send({ ev: "send", sf: ui.sf, id: ui.node("editor").id, text: "original" });
		ctx.sessionManager.branch(fork);
		ctx.sessionManager.appendCustomEntry("replacement");
		ctx.composer.setText("new draft");
		ui.type(delivery("late"));
		expect(submitted).toEqual([]);
		expect(ctx.composer.text()).toBe("new draft");
	});

	it("sends the addressed text once and keeps a late paste editable, even when it matches the send", async () => {
		const ctx = context();
		await using ui = await nativeShell(ctx.shell);
		new InputController(ctx).setupKeyHandlers();
		const submitted: string[] = [];
		ctx.composer.onSubmit = text => submitted.push(text);

		ui.type(listing());
		ui.send({ ev: "send", sf: ui.sf, id: ui.node("editor").id, text: "message" });
		expect(submitted).toEqual([]);

		ui.type(delivery("late"));
		expect(submitted).toEqual(["message"]);
		expect(ctx.composer.text()).toBe("late");

		ctx.composer.setCursor(2);
		ui.type(listing());
		ui.send({ ev: "send", sf: ui.sf, id: ui.node("editor").id, text: "late" });
		ui.type(delivery("target", 2));
		expect(submitted).toEqual(["message", "late"]);
		expect(ctx.composer.text()).toBe("target");

		ctx.composer.clearDraft();
		ui.type(listing());
		ui.send({ ev: "send", sf: ui.sf, id: ui.node("editor").id, text: "same" });
		ui.type(delivery("same", 3));
		expect(submitted).toEqual(["message", "late", "same"]);
		expect(ctx.composer.text()).toBe("same");
	});
});
