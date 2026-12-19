import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createRoot, createSurface, effect, signal, type UiEvent, UiNode } from "@oh-my-pi/pi-tui";
import { encodeTspJson } from "@oh-my-pi/pi-tui/native/apc";
import { $which, isEnoent, TempDir } from "@oh-my-pi/pi-utils";
import { TSP_VERSION } from "@oh-my-pi/pi-wire";
import { $ } from "bun";
import { NATIVE_PANE_WORKER_ARG } from "../src/cli/worker-selectors";
import { SplitLayout } from "../src/modes/native-workspace/split-layout";
import type { TernPaneControls, TernPaneMove } from "../src/modes/native-workspace/tern-panes";
import { NativeWorkspace } from "../src/modes/native-workspace/workspace";
import { quotePosixArgv } from "../src/utils/shell-quote";

interface ControlReply {
	ok: boolean;
	error?: string;
	focused?: { id: number };
	nodes?: { text?: string }[];
}

const tern = $which("tern");
const cli = path.resolve(import.meta.dir, "../src/cli.ts");

function relayArgv(endpoint: string): string[] {
	return [process.execPath, cli, NATIVE_PANE_WORKER_ARG, endpoint];
}

test("closing during a split closes the late native block before reporting balance", async () => {
	const splitting = Promise.withResolvers<void>();
	const split = Promise.withResolvers<{ block: number }>();
	const balanced = Promise.withResolvers<number | undefined>();
	let closed: number | undefined;
	const client: TernPaneControls = {
		open() {
			splitting.resolve();
			return split.promise;
		},
		async splitPanes() {
			return [{ block: 1, columns: 120, rows: 40, shown: true }];
		},
		async focused() {
			return 1;
		},
		async focus() {
			throw new Error("The caller had already closed the pane");
		},
		async close(block) {
			closed = block;
		},
		async move() {},
	};
	const workspace = new NativeWorkspace(client, 1, undefined, () => balanced.resolve(closed));
	const opening = workspace.open(
		"late",
		"Late",
		() => {
			throw new Error("The pane must not mount");
		},
		() => {},
	);
	await splitting.promise;
	workspace.close("late");
	split.resolve({ block: 17 });
	await expect(opening).rejects.toThrow("Native workspace view closed");
	expect(await balanced.promise).toBe(17);
});

test("Tern shares Main's lane when another column would make the agents too narrow", () => {
	const portrait = new SplitLayout(1, { columns: 100, rows: 60 }, { w: 9, h: 18 });
	expect(portrait.next()).toEqual({ block: 1, dir: "down" });
	const landscape = new SplitLayout(1, { columns: 120, rows: 40 }, { w: 9, h: 18 });
	const placements = [];
	const moves = [];
	for (const block of [2, 3, 4]) {
		const placement = landscape.next();
		placements.push(placement);
		moves.push(...landscape.add(placement, block));
	}
	expect(placements).toEqual([
		{ block: 1, dir: "right" },
		{ block: 2, dir: "down" },
		{ block: 1, dir: "down" },
	]);
	expect(moves).toEqual([]);
	landscape.remove(3);
	expect(landscape.reflow()).toEqual([{ block: 4, target: 2, dir: "below" }]);
});

test("a visible Tern workspace rotates the whole split, leaving a correctly oriented tree alone", () => {
	const layout = new SplitLayout(1, { columns: 100, rows: 60 }, { w: 9, h: 18 });
	for (const block of [2, 3]) layout.add(layout.next(), block);
	const wide = [
		{ block: 1, columns: 272, rows: 35, shown: true },
		{ block: 2, columns: 135, rows: 35, shown: true },
		{ block: 3, columns: 135, rows: 35, shown: true },
	];
	layout.measure(wide.map(pane => ({ ...pane, shown: false })));
	expect(layout.reflow()).toEqual([]);
	layout.measure(wide);
	expect(layout.reflow()).toEqual([
		{ block: 2, target: 1, dir: "right-of" },
		{ block: 3, target: 2, dir: "below" },
	]);

	// The split tree changes before the PTYs report their new sizes. Intermediate
	// listings from the real daemon must not trigger another move.
	for (const panes of [
		[
			[186, 22],
			[91, 22],
			[186, 22],
		],
		[
			[91, 47],
			[44, 47],
			[44, 47],
		],
	] as const) {
		layout.measure(panes.map(([columns, rows], i) => ({ block: i + 1, columns, rows, shown: true })));
		expect(layout.reflow()).toEqual([]);
	}

	// Main alone now looks portrait. The two columns together still form a wide workspace.
	layout.measure([
		{ block: 1, columns: 135, rows: 72, shown: true },
		{ block: 2, columns: 135, rows: 35, shown: true },
		{ block: 3, columns: 135, rows: 35, shown: true },
	]);
	expect(layout.reflow()).toEqual([]);
	layout.measure([
		{ block: 1, columns: 50, rows: 60, shown: true },
		{ block: 2, columns: 50, rows: 29, shown: true },
		{ block: 3, columns: 50, rows: 29, shown: true },
	]);
	expect(layout.reflow()).toEqual([
		{ block: 2, target: 1, dir: "below" },
		{ block: 3, target: 2, dir: "right-of" },
	]);
});

test("a nearly square Tern window does not alternate split directions as its dividers move", () => {
	const layout = new SplitLayout(1, { columns: 115, rows: 56 }, { w: 8, h: 16 });
	for (const block of [2, 3]) layout.add(layout.next(), block);
	layout.measure([
		{ block: 1, columns: 55, rows: 56, shown: true },
		{ block: 2, columns: 55, rows: 27, shown: true },
		{ block: 3, columns: 55, rows: 27, shown: true },
	]);
	expect(layout.reflow()).toEqual([]);
});

test("a large swarm uses the available width and leaves overflow in the tray", () => {
	const layout = new SplitLayout(1, { columns: 200, rows: 50 }, { w: 9, h: 18 });
	const visible = Math.min(layout.capacity, 18);
	const placements = [];
	for (let i = 0; i < visible; i++) {
		const placement = layout.next();
		placements.push(placement);
		layout.add(placement, i + 2);
	}
	expect(visible).toBeLessThan(18);
	expect(placements.filter(p => p.dir === "right").length).toBeGreaterThan(2);
	expect(placements.slice(0, -1)).not.toContainEqual({ block: 1, dir: "down" });
	expect(placements.at(-1)).toEqual({ block: 1, dir: "down" });
	const removed = layout.agents[1]!;
	layout.remove(removed);
	expect(layout.reflow()).toContainEqual(expect.objectContaining({ block: visible + 1, dir: "below" }));
	expect(layout.agents).not.toContain(removed);
	expect(new Set(layout.agents).size).toBe(visible - 1);
	expect(layout.reflow()).toEqual([]);
});

function realRelayWorkspace(features: readonly string[] = []) {
	const relays = new Map<number, { terminal: Bun.Terminal; process: Bun.Subprocess }>();
	let nextBlock = 1;
	let focused = 1;
	const hello = encodeTspJson("r", { r: "hello", v: TSP_VERSION, term: "tern", kinds: ["text"], features, cols: 80 });
	const client: TernPaneControls = {
		async open(endpoint) {
			let output = "";
			const terminal = new Bun.Terminal({
				data(terminal, bytes) {
					output += Buffer.from(bytes).toString("utf8");
					if (output.includes("\x1b_tsp;q;")) {
						terminal.write(hello);
						output = "";
					}
				},
			});
			const process = Bun.spawn(relayArgv(endpoint), { terminal, timeout: 10_000 });
			const block = ++nextBlock;
			relays.set(block, { terminal, process });
			return { block };
		},
		async splitPanes() {
			return [1, ...relays.keys()].map(block => ({ block, columns: 120, rows: 40, shown: true }));
		},
		async focused() {
			return focused;
		},
		async focus(block) {
			focused = block;
		},
		async close() {},
		async move() {},
	};
	const workspace = new NativeWorkspace(client, 1);
	return {
		workspace,
		client,
		resize(block: number, columns: number, rows: number) {
			const relay = relays.get(block)!;
			relay.terminal.resize(columns, rows);
			// Bun.Terminal changes the PTY size without notifying the relay's process group.
			relay.process.kill("SIGWINCH");
		},
		write(block: number, bytes: string) {
			relays.get(block)!.terminal.write(bytes);
		},
		async [Symbol.asyncDispose]() {
			workspace.dispose();
			for (const { terminal, process } of relays.values()) {
				await process.exited;
				terminal.close();
			}
		},
	};
}

test.skipIf(process.platform === "win32")(
	"automatic Tern splits and moves respect a tab switch during the operation",
	async () => {
		await using relay = realRelayWorkspace();
		const { workspace, client } = relay;
		const split = client.open;
		client.open = async (endpoint, placement) => {
			const result = await split(endpoint, placement);
			await client.focus(10);
			return result;
		};
		const mount = () => ({ surface: createSurface(() => ({})) });
		await workspace.open("agent", "Agent", mount, () => {}, true);
		expect(await client.focused()).toBe(10);
		client.splitPanes = async () => [1, 2].map(block => ({ block, columns: 50, rows: 80, shown: true }));
		const moves: TernPaneMove[] = [];
		client.move = async move => {
			moves.push(move);
			await client.focus(11);
		};
		await workspace.resize();
		expect(moves).toEqual([{ block: 2, target: 1, dir: "below" }]);
		expect(await client.focused()).toBe(11);
		await workspace.open("agent", "Agent", mount, () => {});
		expect(await client.focused()).toBe(2);
	},
	20_000,
);

test.skipIf(process.platform === "win32")(
	"a late relay resize corrects the background split even when Main never resizes",
	async () => {
		await using relay = realRelayWorkspace();
		const { workspace, client } = relay;
		let panes = [{ block: 1, columns: 100, rows: 60, shown: false }];
		client.splitPanes = async () => panes;
		const moves: TernPaneMove[] = [];
		const moved = Promise.withResolvers<void>();
		client.move = async move => {
			moves.push(move);
			moved.resolve();
		};
		await workspace.open(
			"agent",
			"Agent",
			() => ({ surface: createSurface(() => ({})) }),
			() => {},
			true,
		);
		panes = [
			{ block: 1, columns: 272, rows: 35, shown: true },
			{ block: 2, columns: 80, rows: 24, shown: true },
		];
		await workspace.resize();
		expect(moves).toEqual([]);
		panes[1] = { block: 2, columns: 272, rows: 35, shown: true };
		relay.resize(2, 272, 35);
		await moved.promise;
		expect(moves).toEqual([{ block: 2, target: 1, dir: "right-of" }]);
	},
	20_000,
);

test.skipIf(process.platform === "win32")(
	"native workspace panes follow the tray feature negotiated by the real relay",
	async () => {
		await using relay = realRelayWorkspace(["tray"]);
		const disabled = Promise.withResolvers<void>();
		let trayAtMount: boolean | undefined;
		let stopWatching: (() => void) | undefined;
		try {
			await relay.workspace.open(
				"btw",
				"BTW",
				(_close, supports) => {
					trayAtMount = supports("tray");
					stopWatching = createRoot(dispose => {
						effect(() => {
							if (!supports("tray")) disabled.resolve();
						});
						return dispose;
					});
					return { surface: createSurface(() => ({ dock: new UiNode("text", { text: "BTW" }) })) };
				},
				() => {},
			);
			expect(trayAtMount).toBe(true);
			relay.write(2, encodeTspJson("e", { ev: "features", features: [] }));
			await disabled.promise;
		} finally {
			stopWatching?.();
		}
	},
	20_000,
);

test.skipIf(process.platform === "win32")(
	"bracketed paste from one real relay is intercepted there even when another pane is focused",
	async () => {
		await using relay = realRelayWorkspace();
		const { workspace } = relay;
		const intercepted = Promise.withResolvers<{ key: string; text: string }>();
		const dispatched: string[] = [];
		for (const key of ["source", "focused beside it"]) {
			await workspace.open(
				key,
				key,
				() => {
					let node: UiNode;
					const surface = createSurface(() => ({
						dock: (node = new UiNode("text", { text: key, onPaste: () => dispatched.push(key) })),
					}));
					surface.focus(node!);
					return {
						surface,
						intercept(event) {
							if (event.type !== "paste") return false;
							intercepted.resolve({ key, text: event.paste.text });
							return true;
						},
					};
				},
				() => {},
			);
		}
		expect(await workspace.isFocused("focused beside it")).toBe(true);
		relay.write(2, "\x1b[200~side-only clipboard\x1b[201~");
		expect(await intercepted.promise).toEqual({ key: "source", text: "side-only clipboard" });
		expect(dispatched).toEqual([]);
	},
	20_000,
);

test.skipIf(!tern || process.platform === "win32")(
	"a real Tern relay keeps edits and resize in its own pane and tears down on close",
	() => observeHeadlessWorkspace(tern!),
	45_000,
);

async function observeHeadlessWorkspace(tern: string): Promise<void> {
	await using dir = await TempDir.create("@omp-native-workspace-");
	const socket = dir.join("control.sock");
	const home = dir.join("home");
	await fs.mkdir(home);
	const env = {
		PATH: Bun.env.PATH,
		LANG: "en_US.UTF-8",
		SHELL: "/bin/sh",
		HOME: home,
		TERN_CONFIG_DIR: dir.join("tern"),
	};
	const log = Bun.file(dir.join("tern.log"));
	const server = Bun.spawn([tern, "serve", "--control", socket, "--out", dir.path()], {
		cwd: dir.path(),
		env,
		stdin: "ignore",
		stdout: "ignore",
		stderr: log,
		timeout: 60_000,
	});
	async function ctl(...args: string[]): Promise<ControlReply> {
		const result = await $`${tern} ctl --control ${socket} ${args}`.env(env).quiet();
		const reply = result.json() as ControlReply;
		if (!reply.ok) throw new Error(`${args.join(" ")}: ${reply.error}`);
		return reply;
	}
	async function visible(selector: string, text: string): Promise<void> {
		const deadline = performance.now() + 5_000;
		let nodes: ControlReply["nodes"];
		do {
			nodes = (await ctl("tree", selector)).nodes;
			if (nodes?.some(node => node.text === text)) return;
			await Bun.sleep(25);
		} while (performance.now() < deadline && server.exitCode === null);
		throw new Error(`Expected ${JSON.stringify(text)} under ${selector}; found ${JSON.stringify(nodes)}`);
	}
	const focusId = async () => (await ctl("state")).focused?.id;
	let workspace: NativeWorkspace | undefined;
	try {
		const deadline = performance.now() + 10_000;
		for (;;) {
			try {
				await fs.access(socket);
				break;
			} catch (error) {
				if (!isEnoent(error) || performance.now() >= deadline || server.exitCode !== null) throw error;
				await Bun.sleep(25);
			}
		}
		await ctl("size", "1200", "800", "1");
		await ctl("ready");
		const main = (await focusId())!;
		let child: number | undefined;
		// `tern serve` has no session daemon. Use its pane controls as the test adapter;
		// the PTY, relay and Surface Protocol on both sides are the production ones.
		const client: TernPaneControls = {
			async open(endpoint, placement) {
				expect(placement).toEqual({ block: main, dir: "right" });
				await ctl("split", placement.dir);
				await ctl("ready");
				child = await focusId();
				if (child === undefined || child === main) throw new Error("Tern did not focus the split pane");
				const command = `exec ${quotePosixArgv(relayArgv(endpoint))}`;
				await ctl("type", JSON.stringify(command));
				await ctl("key", "Enter");
				return { block: child };
			},
			async focus(block) {
				if ((await focusId()) !== block) await ctl("click", block === main ? "300" : "900", "500");
			},
			focused: focusId,
			async splitPanes() {
				return [{ block: main, columns: 120, rows: 40, shown: true }];
			},
			async move() {},
			async close(block) {
				if ((await focusId()) === block) await ctl("close");
			},
		};
		workspace = new NativeWorkspace(client, main);
		const closed = Promise.withResolvers<void>();
		const draft = signal("");
		const view = await workspace.open(
			"agent",
			"Side agent",
			() => {
				let editor: UiNode;
				const surface = createSurface(() => ({
					main: new UiNode("text", { text: "Private workspace transcript" }),
					dock: (editor = new UiNode("editor", {
						text: draft,
						onEdit: (event: Extract<UiEvent, { type: "edit" }>) => {
							draft.update(value => value.slice(0, event.from) + event.text + value.slice(event.to));
						},
					})),
				}));
				surface.focus(editor!);
				return { surface };
			},
			closed.resolve,
		);
		// The interactive `ctl split` selects its new pane, unlike the daemon's `tern split`.
		expect(await workspace.isFocused("agent")).toBe(true);
		await visible(".sf-text", "Private workspace transcript");
		await client.focus(main);
		expect(await focusId()).toBe(main);
		await workspace.open(
			"agent",
			"Side agent",
			() => {
				throw new Error("Already mounted");
			},
			() => {},
		);
		expect(await workspace.isFocused("agent")).toBe(true);
		await ctl("type", JSON.stringify("side draft"));
		await visible(".sf-editor", "side draft");
		expect(draft()).toBe("side draft");
		const before = view.driver.columns;
		const resized = Promise.withResolvers<number>();
		const off = view.driver.onResize(columns => {
			if (columns !== before) resized.resolve(columns);
		});
		await ctl("size", "900", "800", "1");
		expect(await resized.promise).toBeLessThan(before);
		expect(view.driver.columns).toBeLessThan(before);
		off();
		await ctl("close");
		await closed.promise;
		expect(workspace.get("agent")).toBeUndefined();
		expect(await focusId()).toBe(main);
	} finally {
		workspace?.dispose();
		if (server.exitCode === null) await ctl("quit").catch(() => server.kill());
		await server.exited;
	}
}
