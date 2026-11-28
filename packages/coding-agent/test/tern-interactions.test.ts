/** Drive an installed Tern by screen coordinates; no user panes, credentials, or model requests. */
import { expect, test } from "bun:test";
import * as path from "node:path";
import { isEnoent, TempDir } from "@oh-my-pi/pi-utils";
import { quotePosixArgv } from "../src/utils/shell-quote";
import { skipWithoutTern, startHeadlessTern, type TernControlReply, type TernElement } from "./helpers/headless-tern";

const ANNOTATION_SOURCE = ['const greeting = "hello";', "const answer = 42;", "console.log(greeting);", ""].join("\n");
type TernHarness = {
	ctl: (...args: string[]) => Promise<TernControlReply>;
	visible(
		selector: string,
		match: (node: TernElement) => boolean,
		description: string,
		viewport?: readonly [number, number],
	): Promise<TernElement>;
	click(node: TernElement): Promise<TernControlReply>;
	enterText(text: string): Promise<TernControlReply>;
};

async function withTern(
	run: (harness: TernHarness) => Promise<void>,
	{ annotations = false, session }: { annotations?: boolean; session?: (cwd: string) => readonly unknown[] } = {},
): Promise<void> {
	await using dir = await TempDir.create("@omp-tern-");
	const agent = dir.join("agent");
	await Bun.write(dir.join("sample-note.txt"), "Local completion target\n");
	await Bun.write(dir.join("sample-source.ts"), ANNOTATION_SOURCE);
	await Bun.write(
		path.join(agent, "models.yml"),
		JSON.stringify({
			providers: {
				smoke: {
					baseUrl: "http://127.0.0.1:1/v1",
					apiKey: "unused",
					api: "openai-completions",
					models: ["alpha", "beta"].map(id => ({
						id,
						name: `Smoke ${id}`,
						reasoning: true,
						input: ["text"],
						contextWindow: 32768,
						maxTokens: 4096,
					})),
				},
			},
		}),
	);
	const sessionPath = dir.join("fixture.jsonl");
	const entries = session?.(dir.path());
	if (entries) await Bun.write(sessionPath, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
	await using ui = await startHeadlessTern(dir);
	const { ctl, visible, click, enterText, env, log } = ui;

	try {
		if (annotations) await ctl("reduce-motion", "on");
		await enterText(
			`${quotePosixArgv(["cd", dir.path()])} && exec ${quotePosixArgv([
				"env",
				"-i",
				`PATH=${env.PATH}`,
				`HOME=${env.HOME}`,
				`LANG=${env.LANG}`,
				`PI_CODING_AGENT_DIR=${agent}`,
				"TERM=xterm-256color",
				"TERM_PROGRAM=tern",
				"OMP_SKIP_SETUP=1",
				// Test runtime: keeps omp off the OS keychain.
				"PI_TEST_RUNTIME=1",
				process.execPath,
				path.resolve(import.meta.dir, "../src/cli.ts"),
				...(annotations ? [] : ["--no-extensions"]),
				"--no-skills",
				"--no-rules",
				"--no-lsp",
				...(entries ? ["--session", sessionPath] : ["--no-session"]),
				"--model",
				"smoke/alpha",
				"--thinking",
				"high",
			])}`,
		);
		await ctl("key", "Enter");
		await visible(".sf-row.sf-act", node => node.text === "Smoke alpha", "launched session");
		await run({ ctl, visible, click, enterText });
	} catch (error) {
		if (await log.exists()) console.error((await log.text()).slice(-1600));
		throw error;
	}
}

test.skipIf(skipWithoutTern)(
	"real Tern pointer controls change the model without losing the composed draft",
	async () => {
		await withTern(async ({ ctl, visible, click, enterText }) => {
			const draft = (text: string) =>
				visible(".sf-editor", node => node.text === text, `composer draft ${JSON.stringify(text)}`);
			const chip = (name: string) =>
				visible(".sf-row.sf-act", node => node.text === `Smoke ${name}`, `model chip Smoke ${name}`);

			await chip("alpha");
			await enterText("keep @sample-no");
			await click(
				await visible(".pk-row", node => node.text?.includes("sample-note.txt") === true, "file suggestion"),
			);
			const kept = "keep @sample-note.txt";
			await draft(kept);

			// The nested ring is a different target from the model name, despite sharing its chip.
			const effort = await visible(".sf-effort.sf-act", node => Boolean(node.title), "interactive effort ring");
			await click(effort);
			await visible(
				".sf-effort.sf-act",
				node => Boolean(node.title) && node.title !== effort.title,
				"changed effort level",
			);
			await click(await chip("alpha"));
			await visible(
				".sf-layer > .sf-picker",
				node => node.rect[2] > 0 && node.rect[3] > 0,
				"visible session model picker",
			);
			await enterText("smoke/beta");
			// Beta is visible in the unfiltered list too, at a different coordinate. Wait until
			// the new query is displayed and the filtered row is selected before clicking it.
			await visible(".pk-search", node => node.text === "smoke/beta", "rendered model search");
			await click(
				await visible(".pk-row.sel", node => node.text?.includes("beta") === true, "selected beta result"),
			);
			await chip("beta");
			await visible(".sf-editor.focused", n => n.text === kept, "draft focused again after changing the model");
			// The chip update and closing the native picker are separate frames.
			const closeDeadline = performance.now() + 10_000;
			let pickers = (await ctl("tree", ".sf-layer > .sf-picker")).nodes;
			while (pickers?.length && performance.now() < closeDeadline) {
				await Bun.sleep(25);
				pickers = (await ctl("tree", ".sf-layer > .sf-picker")).nodes;
			}
			expect(pickers).toEqual([]);
		});
	},
	100_000,
);

test.skipIf(skipWithoutTern)(
	"real Tern inserts a newline on Ctrl+Enter without submitting the draft",
	async () => {
		await withTern(async ({ ctl, visible, enterText }) => {
			await enterText("discard me");
			const singleLine = await visible(".sf-editor", node => node.text === "discard me", "initial draft");
			await ctl("key", "Ctrl+Enter");
			await visible(
				".sf-editor",
				node => node.text === "discard me" && node.rect[3] > singleLine.rect[3],
				"draft on two lines after Ctrl+Enter",
			);
		});
	},
	30_000,
);

test.skipIf(skipWithoutTern)(
	"real Tern pointer controls annotate a highlighted source line",
	async () => {
		await withTern(
			async ({ ctl, visible, click, enterText }) => {
				await enterText("/annotate sample-source.ts");
				await ctl("key", "Enter");

				const reviewList = '.sf-list[data-role="omp.review.text"]';
				await visible(`${reviewList} .sf-t-info`, node => node.text === "const", "highlighted TypeScript keyword");
				await ctl("size", "850", "700", "2");
				const isSecondLine = (node: TernElement) => node.text?.includes("const answer = 42;") === true;
				await click(await visible(`${reviewList} .sf-item`, isSecondLine, "visible source line 2"));
				await visible(`${reviewList} .sf-item[aria-selected="true"]`, isSecondLine, "selected source line 2");
				await ctl("key", "a");
				await visible(".sf-text", node => node.text === "Note on line 2", "note editor for the selected line");
				const annotationNote = "Check this exact value.";
				await enterText(annotationNote);
				await ctl("key", "Enter");
				await visible(`${reviewList} .sf-item`, node => node.text?.includes(annotationNote) === true, "saved note");
				await click(
					await visible(
						'[data-role="omp.actions"] [data-role="omp.btn"]',
						node => node.text === "Paste into prompt",
						"paste annotations action",
					),
				);
				await visible(
					'.sf-card[data-role="omp.composer.chip"]',
					node => node.text?.includes("Feedback on") === true,
					"annotation feedback pasted into the composer",
				);
			},
			{ annotations: true },
		);
	},
	100_000,
);

function annotationSession(cwd: string): readonly unknown[] {
	const timestamp = new Date().toISOString();
	const userMessage = (id: string, parentId: string | null, text: string) => ({
		type: "message",
		id,
		parentId,
		timestamp,
		message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
	});
	return [
		{ type: "session", version: 3, id: crypto.randomUUID(), timestamp, cwd },
		userMessage(
			"11111111",
			null,
			[
				"sessionWholeTurnOnly",
				"",
				"```ts",
				'const sessionBlockOne = "first";',
				"```",
				"",
				"```ts",
				'const sessionBlockTwo = "second";',
				"```",
			].join("\n"),
		),
		userMessage("22222222", "11111111", "newerTurnWithoutBlocks"),
	];
}

test.skipIf(skipWithoutTern)(
	"`/copy` and `/annotate session` preserve block previews and exact selection on desktop and phone",
	async () => {
		for (const command of ["/copy", "/annotate session"] as const) {
			await withTern(
				async ({ ctl, visible, click, enterText }) => {
					for (const mode of ["desktop", "phone"] as const) {
						const viewport = mode === "phone" ? ([390, 844] as const) : ([1200, 800] as const);
						async function pressVisible(
							selector: string,
							match: (node: TernElement) => boolean,
							description: string,
						) {
							const node = await visible(selector, match, description, viewport);
							if (mode === "desktop") {
								await click(node);
								return;
							}
							const [x, y, w, h] = node.rect;
							const coords = [String(x + w / 2), String(y + h / 2)];
							await ctl("touch", "down", "1", ...coords);
							await ctl("touch", "up", "1", ...coords);
						}

						if (mode === "phone") {
							await ctl("size", String(viewport[0]), String(viewport[1]), "2");
							await ctl("phone", "on");
						}
						const context = `${mode} ${command}`;
						if (mode === "phone")
							await pressVisible(".sf-editor", node => node.text === "What are we cooking?", "phone composer");
						await enterText(command);
						if (mode === "phone")
							await pressVisible(
								"[title]",
								node => node.title?.startsWith("Send") === true,
								"phone Send button",
							);
						else await ctl("key", "Enter");
						await visible(
							".sf-picker .pk-row.sel",
							node => node.text?.includes("newerTurnWithoutBlocks") === true,
							`${context}: latest turn initially selected`,
							viewport,
						);
						const isEarlierTurn = (node: TernElement) => node.text?.includes("sessionWholeTurnOnly") === true;
						await pressVisible(".sf-picker .pk-row", isEarlierTurn, `${context}: earlier turn with two blocks`);
						await visible(
							".sf-picker .pk-row.sel",
							isEarlierTurn,
							`${context}: earlier turn highlighted`,
							viewport,
						);
						await pressVisible('.sf-picker .pk-btn[title^="Blocks"]', () => true, `${context}: Blocks action`);

						const preview = '.sf-section[data-role="omp.picker.block.focused"]';
						if (mode === "desktop")
							await visible(
								preview,
								node => node.text?.includes("sessionBlockOne") === true,
								`${context}: full first-block preview beside the list`,
								viewport,
							);
						// The timeline label also contains this snippet; match a descended block row.
						const isSecondBlock = (node: TernElement) =>
							node.text?.startsWith("ts ·") === true && node.text.includes("sessionBlockTwo");
						if (command === "/copy") {
							// Browse without changing the system clipboard.
							await visible(".sf-picker .pk-row", isSecondBlock, `${context}: second block row`, viewport);
							await pressVisible('.sf-picker .pk-btn[title^="Back"]', () => true, `${context}: Back action`);
							await visible(
								".sf-picker .pk-row.sel",
								isEarlierTurn,
								`${context}: Back restores the turn`,
								viewport,
							);
							if (mode === "phone") continue;
							await pressVisible('.sf-picker .pk-btn[title^="Close"]', () => true, `${context}: Close action`);
							const deadline = performance.now() + 2_000;
							while ((await ctl("tree", ".sf-layer > .sf-picker")).nodes?.length) {
								if (performance.now() > deadline) throw new Error(`${context}: picker did not close`);
								await Bun.sleep(25);
							}
							continue;
						}
						await pressVisible(".sf-picker .pk-row", isSecondBlock, `${context}: second block row`);
						if (mode === "desktop")
							await pressVisible(
								preview,
								node => node.text?.includes("sessionBlockTwo") === true,
								`${context}: click the second-block side preview`,
							);
						const source = await visible(
							'.sf-list[data-role="omp.review.text"]',
							node => node.text?.includes("sessionBlockTwo") === true,
							`${context}: annotation contains the second snippet`,
							viewport,
						);
						expect(source.text).not.toContain("sessionWholeTurnOnly");
						expect(source.text).not.toContain("sessionBlockOne");
						if (mode === "desktop") await ctl("key", "Escape");
					}
				},
				{ annotations: true, session: annotationSession },
			);
		}
	},
	100_000,
);

const TRAY = ".sf-dock .sf-tray";
const CARD = `${TRAY} .sf-tray-card`;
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

async function startBtwFixture(dir: TempDir) {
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
		expect(cards[0]!.text).toContain("Geometry thread");
		expect(cards[1]!.text).toContain("Notes thread");
		expect(cards[0]!.rect[0]).toBeLessThan(cards[1]!.rect[0]);
		expect(cards[0]!.rect[1]).toBeCloseTo(cards[1]!.rect[1]);
		expect(cards.every(card => card.rect[3] > 0 && bottom(card) <= composer.rect[1])).toBe(true);
	},
	35_000,
);

test.skipIf(skipWithoutTern)(
	"real Tern BTW activates a different thread by clicking its card or pressing Enter after an arrow key",
	async () => {
		await using dir = await TempDir.create("@omp-tern-btw-open-");
		await using ui = await startBtwFixture(dir);
		const notes = only((await ui.ctl("tree", `${CARD}:nth-child(2)`)).nodes, "Notes thread card");
		expect(notes.text).toContain("Notes thread");
		await ui.click(notes);
		await ui.visible(
			MESSAGE,
			node => node.text === "Notes thread saved answer.",
			"Notes thread transcript after clicking its card",
		);
		await ui.ctl("key", "Left");
		await ui.visible(
			`${CARD}[aria-selected='true']`,
			node => node.text?.includes("Geometry thread") === true,
			"keyboard cursor on the first card without activating it",
		);
		expect((await ui.ctl("tree", MESSAGE)).nodes?.map(node => node.text)).toContain("Notes thread saved answer.");
		await ui.ctl("key", "Enter");
		await ui.visible(MESSAGE, node => node.text === "Geometry thread saved answer.", "first transcript after Enter");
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
			CARD,
			node => node.text?.includes("Created thread 1") === true && node.text.includes("Current"),
			"new thread selected in the tray",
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
		const notes = await ui.visible(CARD, node => node.text?.includes("Notes thread") === true, "Notes card");
		await ui.click(notes);
		await ui.visible(MESSAGE, node => node.text === "Notes thread saved answer.", "selected notes transcript");
		await ui.click(await ui.visible(`${COMPOSER} .sf-editor`, node => node.rect[3] > 0, "expanded BTW draft"));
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
			node => node.text === "Notes thread saved answer.",
			"inactive BTW transcript",
		);
		await ui.click(answer);
		await add();
		await ui.visible(CARD, node => node.text?.includes("Notes thread") === true, "restored thread switcher");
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
	"real Tern BTW right-click Copy answer acts on the card's thread without selecting it",
	async () => {
		await using dir = await TempDir.create("@omp-tern-btw-menu-");
		await using ui = await startBtwFixture(dir);
		const notes = only((await ui.ctl("tree", `${CARD}:nth-child(2)`)).nodes, "right-clickable Notes thread card");
		await ui.click(notes, "right");
		const copy = await ui.visible(
			"[role='menuitem']",
			node => node.text?.trim() === "Copy answer",
			"card context menu's Copy answer",
		);
		await ui.click(copy);
		const clipboard = Bun.file(dir.join("clipboard"));
		expect(await fixtureOutput(clipboard, "right-clicked card's copied reply")).toBe("Notes thread saved answer.");
		expect((await ui.ctl("tree", MESSAGE)).nodes?.map(node => node.text)).toContain("Geometry thread saved answer.");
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
		await using ui = await startBtwFixture(dir);
		const main = only((await ui.ctl("tree", `${TRAY} .sf-tray-main`)).nodes, "inert MAIN label on the BTW tray");
		expect(main.text?.toUpperCase()).toBe("MAIN");
		expect(main.title ?? "").not.toMatch(/back to main/i);
		await ui.click(main);
		const field = only((await ui.ctl("tree", `${COMPOSER} .sf-editor`)).nodes, "BTW editor before Escape");
		await ui.click(field);
		await ui.visible(`${COMPOSER} .sf-editor.focused`, node => node.rect[3] > 0, "focused BTW editor");
		await ui.ctl("key", "Escape");
		const cancelled = Bun.file(dir.join("cancelled-thread"));
		expect(await fixtureOutput(cancelled, "selected thread cancelled by Escape")).toBe("geometry");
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
