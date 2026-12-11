/** Drive BTW's native tray in an isolated Tern session. */
import { expect, test } from "bun:test";
import * as path from "node:path";
import { isEnoent, TempDir } from "@oh-my-pi/pi-utils";
import { quotePosixArgv } from "../src/utils/shell-quote";
import { skipWithoutTern, startHeadlessTern, type TernElement } from "./helpers/headless-tern";

const TRAY = ".sf-dock .sf-tray";
const CARD = `${TRAY} .sf-tray-card`;
const TRAY_PEEK = '[data-role="omp.tray.peek"]';
const COMPOSER = ".sf-dock [data-role^='omp.editor']";
const NEW_THREAD = `${COMPOSER} [data-role='omp.composer.bar'] button`;
const LEGACY_ACTIONS = ".sf-dock button, .sf-dock [data-role='omp.btn']";
const MESSAGE = ".sf-main .sf-md";

function only(nodes: TernElement[] | undefined, description: string): TernElement {
	if (nodes?.length !== 1) throw new Error(`Expected one rendered ${description}; found ${nodes?.length ?? 0}`);
	const [node] = nodes;
	if (!node || node.rect[2] <= 0 || node.rect[3] <= 0) throw new Error(`Rendered ${description} has no area`);
	return node;
}

function bottom({ rect: [, y, , h] }: TernElement) {
	return y + h;
}

/** The preview buttons are visible while the dock is still sliding into place. */
function settledButton(label: string) {
	let last: TernElement | undefined;
	return (node: TernElement) => {
		if (!node.text?.startsWith(label)) return false;
		const settled = Bun.deepEquals(last?.rect, node.rect);
		last = node;
		return settled;
	};
}

/** Await the observed clipboard or cancel write from the real PTY; its I/O is outside Bun's clock. */
async function fixtureOutput(file: Bun.BunFile, description: string): Promise<string> {
	const deadline = performance.now() + 5000;
	do {
		try {
			const text = await file.text();
			if (text) return text;
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		await Bun.sleep(25);
	} while (performance.now() < deadline);
	throw new Error(`Missing fixture output: ${description}`);
}

async function startBtwFixture(dir: TempDir, phase: "ready" | "running" = "ready") {
	const ui = await startHeadlessTern(dir);
	const log = Bun.file(dir.join("fixture.log"));
	try {
		await ui.enterText(
			`exec ${quotePosixArgv([
				"env",
				"-i",
				`PATH=${ui.env.PATH}`,
				`HOME=${ui.env.HOME}`,
				`LANG=${ui.env.LANG}`,
				"PI_TEST_RUNTIME=1",
				"TERM=xterm-256color",
				"TERM_PROGRAM=tern",
				process.execPath,
				path.join(import.meta.dir, "helpers/tern-btw-fixture.ts"),
				dir.join("control.sock"),
				phase,
			])} 2>${quotePosixArgv([log.name!])}`,
		);
		await ui.ctl("key", "Enter");
		await ui.visible(COMPOSER, node => node.text?.includes("tray-fixture-model") === true, "BTW dock composer");
		await ui.visible(MESSAGE, node => node.text === "Geometry thread saved answer.", "selected thread transcript");
		return ui;
	} catch (error) {
		const stderr = (await log.exists()) ? await log.text() : "";
		await ui[Symbol.asyncDispose]();
		throw new Error(`Headless BTW fixture did not render${stderr ? `:\n${stderr}` : ""}`, { cause: error });
	}
}

test.skipIf(skipWithoutTern)(
	"real Tern BTW renders its thread cards in the dock above the composer",
	async () => {
		await using dir = await TempDir.create("@omp-tern-btw-");
		await using ui = await startBtwFixture(dir);
		const tray = only((await ui.ctl("tree", `${TRAY} .sf-tray-strip`)).nodes, "BTW tray card strip in the dock");
		const composer = only((await ui.ctl("tree", COMPOSER)).nodes, "BTW dock composer");
		expect(bottom(tray)).toBeLessThanOrEqual(composer.rect[1]);
		const cards = (await ui.ctl("tree", CARD)).nodes ?? [];
		expect(cards).toHaveLength(2);
		expect(cards[0]!.text).toContain("Notes thread");
		expect(cards[1]!.text).toContain("Geometry thread");
		expect(cards[0]!.rect[0]).toBeLessThan(cards[1]!.rect[0]);
		expect(cards[0]!.rect[1]).toBeCloseTo(cards[1]!.rect[1]);
		expect(cards.every(card => card.rect[3] > 0 && bottom(card) <= composer.rect[1])).toBe(true);
	},
	35_000,
);

test.skipIf(skipWithoutTern)(
	"real Tern BTW aligns its working row with the composer and previews threads from the compact tray",
	async () => {
		await using dir = await TempDir.create("@omp-tern-btw-dots-");
		await using ui = await startBtwFixture(dir, "running");
		// Tern keeps live cards expanded while there's room, even when Main is working.
		// Give the transcript too little height for the cards or the one-line tray.
		await ui.ctl("size", "1200", "360", "2");
		await ui.ctl("wait", "700");
		const activity = '.sf-dock [data-role="omp.hud.activity"]';
		const row = await ui.visible(activity, node => node.text?.includes("Working…") === true, "working row");
		const dock = only((await ui.ctl("tree", ".sf-dock")).nodes, "BTW dock");
		const composer = only((await ui.ctl("tree", COMPOSER)).nodes, "BTW composer");
		expect(row.rect[0]).toBeGreaterThan(dock.rect[0]);
		expect(row.rect[0]).toBeGreaterThanOrEqual(composer.rect[0]);
		expect(row.rect[0] + row.rect[2]).toBeLessThanOrEqual(composer.rect[0] + composer.rect[2]);

		const dot = `${activity} .sf-tray-pip:first-child`;
		await ui.visible(dot, node => node.rect[2] > 0, "Notes thread dot in the working row");
		await ui.ctl("hover", dot);
		await ui.ctl("wait", "500");
		const preview = await ui.visible(
			".sf-tray-float .sf-tray-card",
			node => node.text?.includes("Notes thread") === true,
			"floating Notes thread card",
		);
		expect(preview.text).toContain("Second thread question.");
		expect(preview.text).toContain("tray-fixture-model");
		expect((await ui.ctl("tree", MESSAGE)).nodes?.map(node => node.text)).toContain("Geometry thread saved answer.");
		await ui.click(preview);
		await ui.visible(
			MESSAGE,
			node => node.text === "Notes thread saved answer.",
			"transcript opened from the preview",
		);
	},
	35_000,
);

test.skipIf(skipWithoutTern)(
	"real Tern BTW clicking a thread card expands details and Escape closes it without switching threads",
	async () => {
		await using dir = await TempDir.create("@omp-tern-btw-peek-");
		await using ui = await startBtwFixture(dir);
		const notes = `${CARD}:first-child`;
		// Tern and the BTW process exchange the close action over a real PTY.
		const waitForClose = async () => {
			const deadline = performance.now() + 5_000;
			do {
				if (((await ui.ctl("tree", TRAY_PEEK)).nodes?.length ?? 0) === 0) return;
				await Bun.sleep(25);
			} while (performance.now() < deadline);
			throw new Error("The thread card stayed expanded");
		};
		await ui.visible(notes, node => node.text?.includes("Notes thread") === true, "Notes thread card");
		await ui.ctl("click", notes);
		const detail = await ui.visible(
			TRAY_PEEK,
			node => node.text?.includes("Notes thread saved answer.") === true,
			"expanded Notes thread card with its answer",
		);
		expect(detail.text).not.toContain("Dismiss");
		expect((await ui.ctl("tree", MESSAGE)).nodes?.map(node => node.text)).toContain("Geometry thread saved answer.");

		await ui.ctl("key", "Escape");
		await waitForClose();
		await ui.ctl("click", notes);
		await ui.click(await ui.visible(`${TRAY_PEEK} button`, settledButton("Open"), "Open thread"));
		await ui.visible(MESSAGE, node => node.text === "Notes thread saved answer.", "transcript opened from details");
		await waitForClose();
	},
	35_000,
);

test.skipIf(skipWithoutTern)(
	"real Tern BTW activates the keyboard-selected thread on Enter",
	async () => {
		await using dir = await TempDir.create("@omp-tern-btw-open-");
		await using ui = await startBtwFixture(dir);
		const notes = only((await ui.ctl("tree", `${CARD}:first-child`)).nodes, "Notes thread card");
		expect(notes.text).toContain("Notes thread");
		await ui.click(notes);
		await ui.visible(TRAY_PEEK, node => node.text?.includes("Notes thread") === true, "Notes thread details");
		await ui.ctl("key", "Enter");
		await ui.visible(
			MESSAGE,
			node => node.text === "Notes thread saved answer.",
			"Notes thread transcript after Enter",
		);
		await ui.ctl("key", "Right");
		await ui.visible(
			`${CARD}[aria-selected='true']`,
			node => node.text?.includes("Geometry thread") === true,
			"keyboard cursor on the older card without activating it",
		);
		expect((await ui.ctl("tree", MESSAGE)).nodes?.map(node => node.text)).toContain("Notes thread saved answer.");
		await ui.ctl("key", "Enter");
		await ui.visible(MESSAGE, node => node.text === "Geometry thread saved answer.", "older transcript after Enter");
	},
	35_000,
);

test.skipIf(skipWithoutTern)(
	"real Tern BTW creates a thread through the + next to the composer model chip",
	async () => {
		await using dir = await TempDir.create("@omp-tern-btw-new-");
		await using ui = await startBtwFixture(dir);
		const add = only(
			(await ui.ctl("tree", NEW_THREAD)).nodes?.filter(node => node.text?.trim() === "+"),
			"+ new thread button in the composer bar",
		);
		const model = only(
			(await ui.ctl("tree", `${COMPOSER} [data-role='omp.composer.model']`)).nodes,
			"composer model chip",
		);
		expect(add.rect[0]).toBeGreaterThanOrEqual(model.rect[0] + model.rect[2]);
		expect(add.rect[1]).toBeLessThan(bottom(model));
		expect(bottom(add)).toBeGreaterThan(model.rect[1]);
		await ui.click(add);
		await ui.visible(
			`${CARD}:first-child`,
			node => node.text?.includes("Created thread 1") === true && node.text.includes("Current"),
			"new thread selected in the first tray card",
		);
		expect((await ui.ctl("tree", CARD)).nodes).toHaveLength(3);
	},
	35_000,
);

test.skipIf(skipWithoutTern)(
	"real Tern BTW hides the thread switcher and plus while another pane has focus",
	async () => {
		await using dir = await TempDir.create("@omp-tern-btw-collapsed-");
		await using ui = await startBtwFixture(dir);
		await ui.click(await ui.visible(`${COMPOSER} .sf-editor`, node => node.rect[3] > 0, "expanded BTW draft"));
		await ui.visible(`${COMPOSER} .sf-editor.focused`, node => node.rect[3] > 0, "focused BTW editor");
		const add = () => ui.visible(NEW_THREAD, node => node.text?.trim() === "+", "expanded BTW plus");
		await add();
		await ui.ctl("split", "right");
		const hidden = async (selector: string) =>
			!(await ui.ctl("tree", selector)).nodes?.some(node => node.rect[2] > 0 && node.rect[3] > 0);
		const deadline = performance.now() + 5_000;
		while (!(await hidden(CARD)) && performance.now() < deadline) await Bun.sleep(25);
		expect(await hidden(CARD)).toBe(true);
		expect(await hidden(NEW_THREAD)).toBe(true);
		const answer = await ui.visible(
			MESSAGE,
			node => node.text === "Geometry thread saved answer.",
			"inactive BTW transcript",
		);
		await ui.click(answer);
		await add();
		await ui.visible(CARD, node => node.text?.includes("Geometry thread") === true, "restored thread switcher");
	},
	25_000,
);

test.skipIf(skipWithoutTern)(
	"real Tern BTW keeps the conversation visible while reading and confirming a long inline summary",
	async () => {
		await using dir = await TempDir.create("@omp-tern-btw-approval-");
		await using ui = await startBtwFixture(dir);
		await ui.enterText("approve summary");
		await ui.ctl("key", "Enter");
		const approval = '.sf-dock [data-role="omp.overlay.hook-select"]';
		const findLine = (line: number) =>
			ui.visible(`${approval} .sf-text`, node => node.text === `Summary line ${line}.`, `summary line ${line}`);
		const first = await findLine(1);
		const lastBefore = await findLine(24);
		const send = () => ui.visible(`${approval} *`, node => node.text === "Send" && node.rect[3] > 0, "Send choice");
		const initialSend = await send();
		expect(lastBefore.rect[1]).toBeGreaterThanOrEqual(initialSend.rect[1]);
		await ui.visible(MESSAGE, node => node.text === "Geometry thread saved answer.", "conversation during approval");
		for (let page = 0; page < 4; page++) await ui.ctl("key", "PageDown");
		const last = await findLine(24);
		expect(last.rect[1]).toBeGreaterThanOrEqual(first.rect[1]);
		expect(bottom(last)).toBeLessThanOrEqual((await send()).rect[1]);
		await ui.click(await send());
		expect(await fixtureOutput(Bun.file(dir.join("approval-choice")), "inline approval result")).toBe("sent");
		await ui.visible(COMPOSER, node => node.rect[3] > 0, "composer restored after approval");
	},
	35_000,
);

test.skipIf(skipWithoutTern)(
	"real Tern BTW deletes the previewed thread while retaining the active transcript and its copy action",
	async () => {
		await using dir = await TempDir.create("@omp-tern-btw-delete-");
		await using ui = await startBtwFixture(dir);
		const notes = `${CARD}:first-child`;
		await ui.visible(notes, node => node.text?.includes("Notes thread") === true, "Notes card");
		await ui.ctl("click", notes);
		await ui.click(await ui.visible(`${TRAY_PEEK} button`, settledButton("Delete thread"), "Delete thread"));
		expect(await fixtureOutput(Bun.file(dir.join("deleted-thread")), "thread selected for deletion")).toBe("notes");
		await ui.visible(notes, node => node.text?.includes("Geometry thread") === true, "remaining thread");
		expect((await ui.ctl("tree", CARD)).nodes).toHaveLength(1);
		expect((await ui.ctl("tree", MESSAGE)).nodes?.map(node => node.text)).toContain("Geometry thread saved answer.");
		const copy = ".sf-main [data-role='omp.turn.copy']";
		await ui.visible(copy, node => node.rect[2] > 0, "answer's own copy control");
		await ui.ctl("click", copy);
		expect(await fixtureOutput(Bun.file(dir.join("clipboard")), "copied reply")).toBe(
			"Geometry thread saved answer.",
		);
	},
	35_000,
);

test.skipIf(skipWithoutTern)(
	"real Tern BTW swaps the tray for Threads / New / Close when Agents tray is disabled",
	async () => {
		await using dir = await TempDir.create("@omp-tern-btw-settings-");
		await using ui = await startBtwFixture(dir);
		const fallbackButtons = () =>
			ui
				.ctl("tree", LEGACY_ACTIONS)
				.then(reply =>
					reply.nodes
						?.filter(node => node.rect[2] > 0 && node.rect[3] > 0)
						.flatMap(node => (node.text && ["Threads", "New", "Close"].includes(node.text) ? [node.text] : [])),
				);
		expect(await fallbackButtons()).toEqual([]);
		only((await ui.ctl("tree", TRAY)).nodes, "BTW tray before disabling it");
		await ui.ctl("prefs", "search", "Agents tray");
		const toggle = only(
			(await ui.ctl("tree", "button.pf-sw.on[role='switch']")).nodes,
			"enabled Agents tray preference",
		);
		await ui.click(toggle);
		await ui.ctl("prefs", "close");
		await ui.visible(
			LEGACY_ACTIONS,
			node => node.text === "Threads",
			"fallback Threads button after turning the tray off",
		);
		expect(await fallbackButtons()).toEqual(expect.arrayContaining(["Threads", "New", "Close"]));
		expect((await ui.ctl("tree", TRAY)).nodes ?? []).toEqual([]);
	},
	35_000,
);

test.skipIf(skipWithoutTern)(
	"real Tern BTW MAIN is inert and Escape cancels a reply without creating a thread",
	async () => {
		await using dir = await TempDir.create("@omp-tern-btw-escape-");
		await using ui = await startBtwFixture(dir, "running");
		const field = only((await ui.ctl("tree", `${COMPOSER} .sf-editor`)).nodes, "BTW editor before Escape");
		await ui.click(field);
		await ui.visible(`${COMPOSER} .sf-editor.focused`, node => node.rect[3] > 0, "focused BTW editor");
		await ui.ctl("key", "Escape");
		const cancelled = Bun.file(dir.join("cancelled-thread"));
		expect(await fixtureOutput(cancelled, "selected thread cancelled by Escape")).toBe("geometry");
		await ui.visible(`${TRAY} .sf-tray-main`, node => node.text?.toUpperCase() === "MAIN", "idle MAIN label");
		const main = only((await ui.ctl("tree", `${TRAY} .sf-tray-main`)).nodes, "inert MAIN label on the BTW tray");
		expect(main.title ?? "").not.toMatch(/back to main/i);
		await ui.click(main);
		const cards = (await ui.ctl("tree", CARD)).nodes ?? [];
		expect(cards).toHaveLength(2);
		expect(cards.some(node => node.text?.includes("Created thread"))).toBe(false);
	},
	35_000,
);

test.skipIf(skipWithoutTern)(
	"real Tern BTW draws no Read-only label when a thread is selected",
	async () => {
		await using dir = await TempDir.create("@omp-tern-btw-label-");
		await using ui = await startBtwFixture(dir);
		const labels = (await ui.ctl("tree", ".sf-main .sf, .sf-dock .sf, .sf-layer .sf")).nodes ?? [];
		expect(labels.filter(node => node.text === "Read-only" && node.rect[2] > 0 && node.rect[3] > 0)).toEqual([]);
	},
	35_000,
);
