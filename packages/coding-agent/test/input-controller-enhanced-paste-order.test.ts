import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { Shell } from "@oh-my-pi/pi-coding-agent/ui/shell/shell";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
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

function listing(): string {
	return packet("OK") + packet("DATA", `:mime=${TEXT_MIME}`) + packet("DONE");
}

function delivery(text: string, read = 1): string {
	const id = `:id=paste-${read}`;
	return packet("DATA", `${id}:mime=${TEXT_MIME};${Buffer.from(text).toString("base64")}`) + packet("DONE", id);
}

function context() {
	const ctx = createInteractiveModeContext();
	ctx.interceptInput = handler => ctx.shell.interceptInput(handler);
	ctx.addGlobalKeyHandler = handler => ctx.shell.addGlobalKeyHandler(handler);
	ctx.shell.setHome(ctx.composer.field);
	return ctx;
}

async function setup() {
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
	await shell.start({ theme: currentTheme, driver: term.options, native: false });
	new InputController(ctx, { readImage: async () => null, readText: async () => "" }).setupKeyHandlers();
	return { term, ctx, interrupts: () => interrupts };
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

	it("holds an addressed TSP send behind the paste, without appending the draft to the submitted text", async () => {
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
		expect(ctx.composer.text()).toBe("");
	});
});
