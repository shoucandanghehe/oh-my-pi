/**
 * The terminal backend: an in-process TSP renderer.
 *
 * Each frame paints the surface's regions with the kind painters and hands
 * the writer a {@link FramePlan}: settled `main` blocks retire into terminal
 * history exactly once, in order (only when the live tail no longer fits; a
 * streaming block's stable head may go ahead of it), the rest of `main` plus
 * `dock` form the mutable viewport, and `layer` nodes composite over it (or
 * take the alternate screen when fullscreen). A live tail taller than the
 * room is allocated: every unsettled block keeps a row, the newest take the
 * rest, a summary row stands for what does not fit. In the `fullscreen`
 * screen mode every frame is an alternate-screen frame instead: the dock is
 * pinned to the bottom and `main` scrolls above it in an app-owned window
 * (following its tail, or anchored to a block); nothing reaches history until
 * the shutdown flush. Replays (a lost display,
 * a block inserted above history, a streaming head whose history rows no
 * longer match) rewrite the ledger under a fresh id; {@link TermBackend.flush}
 * writes everything into history at shutdown. The protocol, its invariants and
 * how they map here: docs/tui-core-renderer.md.
 *
 * The opt-in app viewport keeps `main` scrollable on the alternate screen
 * instead, sharing the painters, dock, layers, input router and writer.
 *
 * Input becomes the same events a Tern terminal sends: keys first offer
 * themselves to `onKey` handlers from the focused node up, then to the
 * focused kind's widget (an editor turns them into `edit` events); clicks
 * resolve through the last frame's hit regions.
 */
import { segmentGraphemes } from "@oh-my-pi/pi-utils/graphemes";
import type {
	FramePlan,
	HistoryRowMark,
	InputEvent,
	MouseEvent,
	TerminalCapabilities,
	TerminalDriver,
} from "../driver/contract";
import { dropCutImages } from "../driver/images/anchor";
import { DEFAULT_CELL, layoutCell } from "../driver/images/fit";
import { KITTY_PLACEHOLDER } from "../driver/images/kitty";
import type { TerminalImages } from "../driver/images/store";
import { maskOverlayImages, splitImageRow } from "../driver/images/viewport";
import { column, normalizeRow } from "../driver/output/ansi";
import { bubbleEvent, bubbleKey, bubblePaste, keypathOf, pathTo } from "../dispatch";
import type { ScrollRequest, UiNode } from "../node";
import {
	type Accessor,
	batch,
	computed,
	createRoot,
	effect,
	type Reactive,
	read,
	type Signal,
	signal,
	untrack,
} from "../reactive";
import { isSettled, type Surface } from "../surface";
import type { Theme } from "../theme/contract";
import { padTo, sliceCells, sliceColumns, truncate, visibleWidth } from "../text/width";
import type { AnsiWorkspaceRail, WorkspacePaneMinimum, WorkspaceSurface } from "../workspace";
import { FullscreenWindow, isFullscreen } from "./fullscreen-window";
import {
	type Block,
	type Cell,
	DEFAULT_SPINNER_INTERVAL_MS,
	type PaintEnvironment,
	type PaintImages,
	paintNode,
	type PointerHover,
	releasePaintCache,
} from "./paint";
import { type FrameHit, type InputFrame, type PointerCover, TerminalWorkspace, type WorkspacePane } from "./workspace";
import { type WidgetContext, widgetContext, widgetFor } from "./widgets";
import "./painters";

/** Tick of a block drawing smooth motion (a shimmer sweep), ms. */
const SMOOTH_TICK_MS = 1000 / 20;

/**
 * Where a session draws: `inline` on the normal screen (settled blocks retire into terminal
 * history), or `fullscreen` on the alternate screen (`main` scrolls in an app-owned window above
 * the pinned dock; history is written only by the shutdown flush).
 */
export type ScreenMode = "inline" | "fullscreen";

/** Adjust the active transcript selection from the keyboard. */
export type SelectionMotion = "left" | "right" | "up" | "down" | "line-start" | "line-end" | "clear";

/** A terminal-only viewport action, not a native node scroll request. */
export type TranscriptScroll =
	| ScrollRequest["by"]
	| "half-up"
	| "half-down"
	| "previous-prompt"
	| "next-prompt"
	| number;

/** Options for replaying terminal scrollback from the current transcript. */
export interface ReplayOptions {
	/** Keep an inline dock that has already reached the bottom at the same terminal size. */
	readonly preserveDock?: boolean;
	/**
	 * The dock gave up rows for good (a dismissed panel): replay only if the next inline frame would
	 * hold them as blank rows over a dock at the bottom; the replay lets the dock leave the bottom.
	 */
	readonly ifHeld?: boolean;
}

/** Options of a {@link TermBackend}. */
export interface TermBackendOptions extends WorkspaceSurface {
	readonly driver: TerminalDriver;
	readonly theme: Accessor<Theme>;
	readonly ansiWorkspaceMainMinimum?: WorkspacePaneMinimum;
	/**
	 * Blank rows between two consecutive non-empty `main` blocks (the
	 * transcript's separator; compact runs pack with 0). Default 1.
	 */
	readonly separator?: (above: UiNode, below: UiNode) => number;
	/** Shortest gap between frames, ms (a frame-rate cap; may change at runtime). Default 16. */
	readonly frameInterval?: Reactive<number>;
	/** Force OSC 8 hyperlinks on or off; undefined follows the terminal's capability. */
	readonly hyperlinks?: Accessor<boolean | undefined>;
	/** Allow OSC 66 sized text (Markdown H1) where the terminal draws it. Default: never. */
	readonly textSizing?: Accessor<boolean>;
	/**
	 * The terminal clock painters read (tests script it). Default: the wall
	 * clock, advanced on every animation tick.
	 */
	readonly clock?: Accessor<number>;
	/**
	 * Milliseconds per spinner frame (may change at runtime); 0 draws spinners still. The animation
	 * tick of terminal-clocked kinds runs at this interval when it is faster than
	 * {@link DEFAULT_SPINNER_INTERVAL_MS}, else at the default, so a slow or still spinner never slows
	 * other clock readers (pulses, strikes, progress slides). Default {@link DEFAULT_SPINNER_INTERVAL_MS}.
	 */
	readonly spinnerInterval?: Reactive<number>;
	/** Decorative motion off (blink, fade, pulse, sweeps): such kinds draw their still frame. Default false. */
	readonly reduceMotion?: Accessor<boolean>;
	/**
	 * Inline images painters draw (the process driver's `TerminalImages`).
	 * Absent: `image` nodes show their text fallback. The frame loop settles
	 * the budget through `driver.images`.
	 */
	readonly images?: PaintImages;
	/** Where the session draws (may change at runtime: frames follow it). Default `inline`. */
	readonly screen?: Accessor<ScreenMode>;
	/** Copy plain transcript text through the host's clipboard service. */
	readonly copySelection?: (text: string) => void;
	/** Copy non-empty fullscreen selections on release (default true). */
	readonly copyOnSelect?: Accessor<boolean>;
	/** Fullscreen wheel rows per report; 0 (default) follows the terminal's input velocity. */
	readonly wheelLines?: Accessor<number>;
	/** Reserve a fullscreen transcript column and show a scrollbar on overflow (default true). */
	readonly scrollbar?: Accessor<boolean>;
	/** Append the transcript to normal-screen history on a graceful fullscreen exit (default true). */
	readonly exitTranscript?: Accessor<boolean>;
	/** Whether a transcript node starts a semantic prompt. */
	readonly isPrompt?: (node: UiNode) => boolean;
	/**
	 * Mark replayed history rows again (OSC 133 prompt zones). Off where the terminal keeps the marks a
	 * scrollback clear erased, so each replay would add another set. Default true.
	 */
	readonly replayHistoryMarks?: Accessor<boolean>;
}

/** A history batch offered to the driver until it acknowledges the id. */
interface PendingBatch {
	readonly history: NonNullable<FramePlan["history"]>;
	/** Marks offered with this batch; they are spent only when the driver acknowledges it. */
	readonly marked?: ReadonlyMap<object, HistoryRowMark>;
	/** A replay that marks its rows again: once written, only its own marks are spent. */
	readonly remarked?: boolean;
	/** Live main nodes the batch writes whole (committed on acknowledgement). */
	readonly nodes: readonly UiNode[];
	/** The `main` list the batch was prepared from: a block added or removed prepares it again. */
	readonly main: readonly UiNode[];
	/**
	 * Live blocks painted to decide the batch, indexed from the commit frontier (`nodes` first): any
	 * repaint prepares it again, since a block that shrank or grew changes the pressure.
	 */
	readonly blocks: readonly (Block | undefined)[];
	/**
	 * For a replay, the blocks of `main` before the frontier that it writes again. A repaint of any
	 * of them prepares it again, so a prompt mark turned off meanwhile is not written.
	 */
	readonly replayed?: readonly Block[];
	/** Nodes whose own rows the batch writes (not only a separator): see {@link TermBackend.contentInHistory}. */
	readonly content: readonly UiNode[];
	/** A streaming node's stable head moved into history: its emitted rows after this batch. */
	readonly head?: { readonly node: UiNode; readonly rows: readonly string[]; readonly count: number };
	/** The last non-empty block whose rows this batch writes. */
	readonly last: UiNode | undefined;
	/** Columns the rows were painted at: a batch still unwritten at another width is prepared again. */
	readonly width: number;
	/** Rows the live tail had: a dock or screen height change prepares the batch again. */
	readonly capacity: number;
}

/**
 * The rows of a live node already in terminal history (a streaming head, a
 * settled block retired row by row): the first `count` of `rows`, painted at
 * `width`. Each frame checks the node still paints exactly those rows first;
 * a node that changed them anyway (a stable head that was not) replays
 * history. At another width the rows cannot match: the prefix is mapped by
 * its words instead ({@link remapEmitted}), and history keeps its old width.
 * The separator above the node went with the first write, even with no row.
 */
interface Emitted {
	readonly rows: readonly string[];
	readonly count: number;
	readonly width: number;
	/** The last block found to start with them. */
	verified: Block | undefined;
	/** At another width (a resize the driver does not replay, or not yet): the rows holding them there. */
	mapped?: { readonly width: number; readonly block: Block; readonly count: number };
}

/**
 * The inline viewport's place on screen at a size, as far as the backend can tell: `below` history
 * rows were written since the screen was last cleared or resized, and once those plus the viewport
 * reached the screen's height the viewport sits at its bottom (`bottom`), holding `rows` rows and
 * spanning `span` from its top (more when it shrank with no dock to pad it down).
 */
interface Pin {
	readonly width: number;
	readonly height: number;
	readonly below: number;
	readonly bottom: boolean;
	/** Survives intermediate frames in a resize burst until the writer rebuilds the normal screen. */
	readonly reachedBottom: boolean;
	readonly rows: number;
	readonly span: number;
}

/** Screen rows above an inline viewport at this size (0 without a pin that reaches it). */
function screenAbove(pin: Pin | undefined, width: number, height: number): number {
	if (!pin || pin.width !== width || pin.height !== height) return 0;
	return pin.bottom ? Math.max(0, height - pin.span) : pin.below;
}

interface Placed {
	readonly block: Block;
	/** Viewport row of the block's first row. */
	readonly top: number;
	/** Viewport column of the block's first column. */
	readonly left: number;
}

/**
 * The paint seam over a driver's image store: its rows, the layout cell (the
 * reported cell reshaped to the displayed cell's aspect), the raster cell
 * (the reported cell; a default until the terminal reports one), and whether
 * an image is still being prepared.
 */
export function driverImages(
	images: Pick<TerminalImages, "rows" | "measure" | "pending">,
	capabilities: () => TerminalCapabilities,
): PaintImages & Pick<TerminalImages, "measure"> {
	return {
		rows: (source, request) => images.rows(source, request),
		measure: (source, request) => images.measure(source, request),
		cell: () => {
			const caps = capabilities();
			return layoutCell(caps.cell ?? DEFAULT_CELL, caps.cellAspect);
		},
		rasterCell: () => capabilities().cell ?? DEFAULT_CELL,
		pending: () => images.pending(),
	};
}

/**
 * Columns a non-fullscreen overlay takes: its `size` fraction of the screen,
 * or the terminal-only `term.width` (`"full"`, or a cell count) for sheets
 * whose terminal look spans the screen while Tern sizes them itself.
 */
function overlayWidth(node: UiNode, columns: number): number {
	const props = node.props() as { size?: "sm" | "md" | "lg"; term?: { width?: unknown } };
	const fixed = props.term?.width;
	if (fixed === "full") return columns;
	if (typeof fixed === "number") return Math.max(1, Math.min(columns, Math.floor(fixed)));
	const size = props.size ?? "md";
	const fraction = size === "sm" ? 0.5 : size === "lg" ? 0.9 : 0.7;
	return Math.max(1, Math.min(columns, Math.round(columns * fraction)));
}

/**
 * The screen edge a layer node holds to (`top`, `bottom`, else centered): its
 * `anchor`, or the terminal-only `term.anchor` for sheets whose terminal look
 * sits elsewhere than Tern puts them.
 */
function layerAnchor(node: UiNode): string {
	const props = node.props() as { anchor?: unknown; term?: { anchor?: unknown } };
	if (typeof props.term?.anchor === "string") return props.term.anchor;
	return typeof props.anchor === "string" ? props.anchor : "center";
}

/** Overlay `block` onto `rows` at (`top`, `left`), cutting the rows underneath. */
function composite(
	rows: string[],
	block: Block,
	top: number,
	left: number,
	width: number,
	fullscreenSession: boolean,
	splitGraphics: boolean,
): void {
	for (let i = 0; i < block.rows.length; i++) {
		const target = top + i;
		if (target < 0 || target >= rows.length) continue;
		const base = padTo(rows[target] ?? "", width);
		const raw = block.rows[i]!;
		const images = splitGraphics ? splitImageRow(raw) : undefined;
		const cell = images?.text ?? raw;
		const cellWidth = visibleWidth(cell);
		const before = padTo(base, left);
		const afterStart = left + cellWidth;
		// The tail keeps the base row's cells right of the overlay.
		let after = "";
		if (afterStart < width) {
			const full = padTo(base, width);
			// Placeholder colors and diacritics are image coordinates, not decoration.
			after =
				fullscreenSession && full.includes(KITTY_PLACEHOLDER)
					? sliceColumns(full, afterStart, width)
					: sliceAfter(full, afterStart);
		}
		rows[target] = `${before}\x1b[0m${cell}\x1b[0m${after}`;
		for (const image of images?.images ?? []) rows[target] += column(left + image.x) + image.bytes;
	}
}

function sliceAfter(text: string, column: number): string {
	// Re-measured by the writer; styles of the cut prefix are reset above.
	let col = 0;
	let index = 0;
	for (const { segment } of segmentGraphemes(Bun.stripANSI(text))) {
		if (col >= column) break;
		col += Bun.stringWidth(segment);
		index += segment.length;
	}
	return Bun.stripANSI(text).slice(index);
}

/** Whether `rows` start with the `count` rows of `emitted` in history. */
function startsWith(rows: readonly string[], emitted: readonly string[], count: number): boolean {
	if (rows !== emitted) {
		for (let i = 0, n = Math.min(count, rows.length); i < n; i++) if (rows[i] !== emitted[i]) return false;
	}
	// The one row a head may take back: the separator after its stable blocks, once its tail draws nothing
	// (a reference definition).
	return rows.length >= count || (rows.length === count - 1 && Bun.stripANSI(emitted[count - 1]!).trim() === "");
}

/** The letters and digits of `row` (borders, bullets, padding and wrapping are not content). */
function content(row: string): string {
	return Bun.stripANSI(row).replace(NOT_CONTENT, "");
}

const NOT_CONTENT = /[^\p{L}\p{N}]+/gu;

/**
 * Rows of `rows` (a block painted at a new width) that hold the `count` rows of `emitted` in history
 * (painted at the width they were written at), compared by their letters and digits, so a word or a
 * URL the old width broke across rows still matches. `exact`: the rows end where history does; else
 * the last row holds content on both sides (a cut inside a paragraph) and stays live, repeating its
 * history part once.
 */
function remapEmitted(
	rows: readonly string[],
	emitted: readonly string[],
	count: number,
): { readonly count: number; readonly exact: boolean } {
	let history = "";
	for (let i = 0; i < count; i++) history += content(emitted[i]!);
	let matched = 0;
	let mapped = 0;
	for (let row = 0; row < rows.length && matched < history.length; row++) {
		const own = content(rows[row]!);
		if (!history.startsWith(own, matched)) break;
		matched += own.length;
		mapped = row + 1;
	}
	// Content-free rows that ended the old prefix (a separator, a border) went with it.
	let trailing = 0;
	while (trailing < count && content(emitted[count - 1 - trailing]!) === "") trailing++;
	while (trailing > 0 && mapped < rows.length && content(rows[mapped]!) === "") {
		mapped++;
		trailing--;
	}
	return { count: mapped, exact: matched === history.length };
}

/** The first index of ascending `values` holding at least `value`. */
function lowerBound(values: readonly number[], value: number): number {
	let lo = 0;
	let hi = values.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (values[mid]! < value) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** Drop a fitted dock block's caches together with the child blocks it composes. */
function releasePaintTree(node: UiNode): void {
	releasePaintCache(node);
	for (const child of node.children()) releasePaintTree(child);
}

/** See the module docs. */
export class TermBackend {
	readonly #surface: Surface;
	readonly #driver: TerminalDriver;
	readonly #workspace: TerminalWorkspace;
	/** Whether the frame composes multiple panes rather than one full-width surface. */
	readonly #split = signal(false);
	readonly #options: TermBackendOptions;
	readonly #env: PaintEnvironment;
	// A content frame can absorb a tick in the same millisecond as the last sample. Clock readers
	// still have to run to renew their request for ticks, even if the wall time hasn't changed.
	readonly #clock: Signal<number> = signal(Date.now(), { equals: false });
	/** The hit under the pointer, from the last mouse report. */
	readonly #hover: Signal<PointerHover | null> = signal<PointerHover | null>(null);
	#pointerRail: AnsiWorkspaceRail | undefined;
	readonly #hyperlinks: Signal<boolean>;
	readonly #textSizing: Signal<boolean>;
	#tick: Timer | undefined;
	#tickDelay = 0;
	#inTick = false;
	#frameRequested = false;
	#frame: Timer | undefined;
	#lastFrame = 0;
	/** Main nodes whose rows are in terminal history: always a prefix of `main` (the commit frontier). */
	#committed = new Set<UiNode>();
	/** The checked list and its first live index, valid until the driver acknowledges history. */
	#frontierChecked: readonly UiNode[] | undefined;
	#frontierStart = 0;
	#pending: PendingBatch | undefined;
	/**
	 * Keys of marks written to terminal history, so a repaint never writes them twice. A replay
	 * clears that history or appends a new copy of it, so it marks the replayed rows again unless
	 * {@link TermBackendOptions.replayHistoryMarks} is off.
	 */
	#marked = new WeakSet<object>();
	/** The last non-empty main block with rows in history (what the first live block is separated from). */
	#historyTail: UiNode | undefined;
	/** Rows of live main nodes already moved into history (streaming heads), not repainted in the viewport. */
	readonly #emitted = new Map<UiNode, Emitted>();
	/** Main nodes with rows of their own in terminal history: a separator alone does not count. */
	readonly #withContent = new Set<UiNode>();
	/** Covering or `fittable` dock nodes composed at a fixed height while the dock overflowed, with the block composed (absent: natural). */
	readonly #dockFit = new WeakMap<UiNode, { readonly height: number; readonly block: Block }>();
	/** The next frame is the shutdown flush (see {@link flush}). */
	#flushing = false;
	/**
	 * Position of the inline viewport on the normal screen. A fullscreen frame leaves it in place.
	 * See {@link Pin} for the geometry carried across history rebuilds.
	 */
	#pin: Pin | undefined;
	/** Blocks the retirement in the frame being composed moves into history (separators may ask). */
	readonly #retiring = new Set<UiNode>();
	#nextPin: Pin | undefined;
	/** A {@link ReplayOptions.ifHeld} replay awaits the next inline frame's decision. */
	#releaseHeld = false;
	/** The owed replay releases a dock held at the bottom instead of keeping it there. */
	#unpin = false;
	#nextHistoryId = 1;
	/** Input map of a full-width frame; composed panes retain their own. */
	#inlineInput: InputFrame | undefined;
	/** The driver lost history: the next frame replays the committed ledger. */
	#replay = false;
	#pointerFocused = true;
	/** Indices of the unsettled `main` nodes, ascending (recomputed when `main` or a settle mark changes). */
	readonly #unsettled: Accessor<readonly number[]>;
	#unsubscribe: (() => void)[] = [];
	/** Disposes the watcher of the last frame's reactive reads. */
	#disposeWatch: (() => void) | undefined;
	#running = false;

	constructor(options: TermBackendOptions) {
		this.#surface = options.surface;
		this.#driver = options.driver;
		this.#options = options;
		this.#hyperlinks = signal(options.driver.capabilities.hyperlinks);
		const terminalHyperlinks = this.#hyperlinks;
		const hyperlinks: Accessor<boolean> = options.hyperlinks
			? () => options.hyperlinks!() ?? terminalHyperlinks()
			: terminalHyperlinks;
		this.#unsettled = createRoot(() =>
			computed(() => {
				const main = options.surface.main();
				const out: number[] = [];
				for (let i = 0; i < main.length; i++) if (!isSettled(main[i]!)) out.push(i);
				return out;
			}),
		);
		this.#textSizing = signal(options.driver.capabilities.textSizing);
		const terminalTextSizing = this.#textSizing;
		const allowTextSizing = options.textSizing;
		this.#env = {
			theme: options.theme,
			clock: smooth => {
				this.#scheduleTick(smooth === true);
				return (options.clock ?? this.#clock)();
			},
			focus: () =>
				this.#split()
					? this.#workspace.pane(this.#workspace.active())!.mount.surface.focused()
					: options.surface.focused(),
			reduceMotion: options.reduceMotion ?? (() => false),
			spinnerInterval: () => read(options.spinnerInterval ?? DEFAULT_SPINNER_INTERVAL_MS),
			hover: this.#hover,
			hyperlinks,
			...(allowTextSizing ? { textSizing: () => !this.#split() && allowTextSizing() && terminalTextSizing() } : {}),
			...(options.images ? { images: options.images } : {}),
		};
		const split = this.#split;
		const copyOsc52 = (text: string): void =>
			options.driver.writeRaw(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
		this.#workspace = new TerminalWorkspace(
			options,
			({ surface, isPrompt }, id) =>
				new FullscreenWindow({
					...options,
					surface,
					isPrompt,
					env: this.#env,
					copySelection: options.copySelection ?? copyOsc52,
					acceptsPointer: () => {
						const input = split.peek() ? this.#workspace.pane(id)?.input : this.#inlineInput;
						return this.#running && this.#pointerFocused && surface.layer() === input?.layer;
					},
					requestRender: () => {
						this.#workspace.invalidate(id);
						this.requestRender();
					},
					settleFrame: () => {
						if (this.#frameRequested) this.renderNow();
					},
					widgetContext: field => this.#widgetContext([field], surface, id),
					paintDock: (width, height) => this.#paintDock(surface, width, height),
				}),
			options.ansiWorkspaceMainMinimum,
		);
	}

	get workspace(): TerminalWorkspace | undefined {
		return this.#options.screen?.() === "fullscreen" ? this.#workspace : undefined;
	}

	get #activeWindow(): FullscreenWindow {
		return this.#split.peek() ? this.#workspace.pane(this.#workspace.active())!.window : this.#workspace.main.window;
	}

	dispose(): void {
		this.stop();
		this.#workspace.dispose();
	}

	/** Start rendering and routing input on a started driver (the host owns the driver's lifecycle). */
	start(): void {
		if (this.#running) return;
		this.#running = true;
		this.#pointerFocused = true;
		this.#clock.set(Date.now());
		this.#workspace.resize(this.#driver.columns, this.#driver.rows);
		// Restarted (after a suspend): what the terminal holds is unknown, history is written again.
		this.#pin = undefined;
		if (this.#committed.size > 0 || this.#emitted.size > 0) this.#requestReplay();
		this.#unsubscribe.push(
			this.#driver.onInput(event => this.#routeInput(event, true)),
			this.#driver.onResize((width, height) => {
				this.#workspace.resize(width, height);
				this.requestRender();
			}),
			this.#driver.onCapabilities(capabilities => {
				this.#hyperlinks.set(capabilities.hyperlinks);
				this.#workspace.invalidate();
				this.#textSizing.set(capabilities.textSizing);
				this.requestRender();
			}),
			this.#driver.onReplay(cause => {
				const pin = this.#pin;
				this.#pin =
					cause === "resize-rebuild" && pin?.reachedBottom
						? { ...pin, width: this.#driver.columns, height: this.#driver.rows, bottom: true }
						: undefined;
				// A batch still unwritten (a replay included) is prepared again for the new display.
				this.#requestReplay();
				this.requestRender();
			}),
		);
		this.renderNow();
	}

	/** Stop rendering and routing input; the driver stays as it is. */
	stop(): void {
		if (!this.#running) return;
		this.#running = false;
		clearTimeout(this.#frame);
		clearTimeout(this.#tick);
		this.#frame = undefined;
		this.#tick = undefined;
		this.#frameRequested = false;
		for (const off of this.#unsubscribe.splice(0)) off();
		this.#disposeWatch?.();
		this.#disposeWatch = undefined;
		this.#workspace.pause();
	}

	/**
	 * Graceful shutdown: one last frame writes the whole transcript into
	 * terminal history (every live `main` block as it is now, settled or not,
	 * after the ledger a pending replay still owes) and keeps the dock as the
	 * viewport. A driver that cannot write inline yet (mid-resize) writes it
	 * when it stops. Side pane transcripts never go into terminal history.
	 */
	flush(): void {
		if (!this.#running) return;
		if (this.#options.screen?.() === "fullscreen" && this.#options.exitTranscript?.() === false) return;
		// An unwritten batch was never written: the flush batch takes its rows (a replay stays owed).
		this.#pending = undefined;
		this.#flushing = true;
		try {
			this.renderNow();
		} finally {
			this.#flushing = false;
		}
	}

	/** Whether `node` has rows in terminal history (retired whole, or a streaming head), or a batch writing them. */
	retired(node: UiNode): boolean {
		if (this.#committed.has(node) || this.#emitted.has(node) || this.#retiring.has(node)) return true;
		const pending = this.#pending;
		return pending !== undefined && (pending.head?.node === node || pending.nodes.includes(node));
	}

	/** Clear and replay the screen, optionally keeping the dock of the same transcript anchored. */
	replayHistory(options?: ReplayOptions): void {
		if (options?.ifHeld) {
			this.#releaseHeld = true;
			this.requestRender();
			return;
		}
		const pin = this.#pin;
		this.#driver.resetDisplay();
		// resetDisplay invalidates this display synchronously; a fresh display starts without a pin.
		if (options?.preserveDock) this.#pin = pin;
	}

	/** Whether the driver acknowledged rows of `node`'s own content in history, not only the separator above it. */
	contentInHistory(node: UiNode): boolean {
		return this.#withContent.has(node);
	}

	/**
	 * Scroll the fullscreen transcript window: by `by` (a page is the window less one row), or by a
	 * row count (negative: up). Scrolling to the end follows the tail again. False when no window is
	 * on screen (inline mode, a fullscreen layer up): the caller's key goes elsewhere.
	 */
	scroll(by: TranscriptScroll): boolean {
		return this.#running && this.#activeWindow.scroll(by);
	}

	/** Open a terminal-local transcript search without moving focus or editing the composer's draft. */
	openSearch(): boolean {
		return this.#running && this.#activeWindow.openSearch();
	}

	/** Schedule a frame (coalesced, at most one per frame interval). */
	requestRender(): void {
		if (!this.#running || this.#frameRequested) return;
		this.#frameRequested = true;
		if (this.#inTick) return;
		const interval = untrack(() => read(this.#options.frameInterval ?? 16));
		const wait = Math.max(0, this.#lastFrame + interval - performance.now());
		this.#frame = setTimeout(() => this.renderNow(), wait);
	}

	/** Present the frame a change scheduled now instead of at its timer; nothing when none is pending. */
	presentPending(): void {
		if (this.#frameRequested) this.renderNow();
	}

	/** Paint and present a frame now. */
	renderNow(): void {
		if (!this.#running) return;
		if (this.#tick !== undefined) {
			// This frame carries the animation too. Drop the old watcher before updating the clock:
			// only the *new* visible blocks should repaint and ask for the next tick.
			clearTimeout(this.#tick);
			this.#tick = undefined;
			this.#disposeWatch?.();
			this.#disposeWatch = undefined;
			this.#clock.set(Date.now());
		}
		this.#present();
	}

	#present(): void {
		this.#frameRequested = false;
		clearTimeout(this.#frame);
		this.#frame = undefined;
		this.#lastFrame = performance.now();
		let plan = this.#composeWatched();
		// An image budget change after painting means the rows it painted are stale.
		for (let pass = 0; pass < 3 && this.#driver.images?.settle(); pass++) {
			this.#workspace.invalidate();
			plan = this.#composeWatched();
		}
		if (this.workspace) this.#workspace.updateTailMotion(this.#options.scrollbar?.() ?? true, this.#split.peek());
		const written = this.#driver.present(plan);
		// A frame whose history the driver did not write was not drawn inline either: the screen is as it was.
		if (!plan.history || written === plan.history.id) this.#pin = this.#nextPin;
		const pending = this.#pending;
		if (pending && written === pending.history.id) {
			const replay = pending.history.kind === "replay";
			if (pending.remarked) this.#marked = new WeakSet();
			if (pending.marked) for (const key of pending.marked.keys()) this.#marked.add(key);
			if (replay) this.#withContent.clear();
			for (const node of pending.content) this.#withContent.add(node);
			for (const node of pending.nodes) {
				this.#committed.add(node);
				this.#emitted.delete(node);
			}
			const head = pending.head;
			if (head) {
				this.#emitted.set(head.node, {
					rows: head.rows,
					count: head.count,
					width: pending.width,
					verified: undefined,
				});
			}
			if (replay || pending.last) this.#historyTail = pending.last;
			this.#pending = undefined;
			this.#frontierChecked = undefined;
			if (replay) {
				this.#replay = false;
				this.#unpin = false;
			}
			// What became eligible while the batch waited retires in the next frame.
			this.requestRender();
		}
	}

	/**
	 * Compose while recording every reactive read (regions, focus, painted
	 * blocks, options): the first change to any of them schedules the next
	 * frame. Each frame replaces the previous frame's watcher.
	 */
	#composeWatched(): FramePlan {
		this.#disposeWatch?.();
		let plan: FramePlan | undefined;
		createRoot(dispose => {
			this.#disposeWatch = dispose;
			effect(() => {
				if (plan) untrack(() => this.requestRender());
				else plan = this.#compose();
			});
		});
		return plan!;
	}

	#scheduleTick(smooth: boolean): void {
		if (!this.#running || this.#options.clock) return;
		const interval = smooth
			? SMOOTH_TICK_MS
			: Math.min(untrack(this.#env.spinnerInterval) || DEFAULT_SPINNER_INTERVAL_MS, DEFAULT_SPINNER_INTERVAL_MS);
		const delay = Math.max(interval, this.workspace ? read(this.#options.frameInterval ?? 0) : 0);
		if (this.#tick !== undefined) {
			if (this.#tickDelay <= delay) return;
			clearTimeout(this.#tick);
		}
		this.#tickDelay = delay;
		this.#tick = setTimeout(this.#onTick, delay);
	}

	readonly #onTick = (): void => {
		this.#tick = undefined;
		this.#inTick = true;
		try {
			// A clock read renews the tick even when equal output keeps the frame watcher clean.
			this.#clock.set(Date.now());
		} finally {
			this.#inTick = false;
		}
		if (this.#frameRequested) this.#present();
	};

	#paint(node: UiNode, width: number, height?: number): Block {
		return paintNode(this.#env, node, width, height);
	}

	/**
	 * The dock's blocks at `width`, first painted at their remembered heights. A covering or
	 * `fittable` block keeps its natural height while the dock fits; when it would not, the block
	 * gets the rows every other block actually takes (a fixed `cx.height`), so earlier ones shrink
	 * first. A fitted block whose room or contents changed is measured at its natural height again.
	 * Every height change repaints the subtree, so the painter's last run is the block composed on
	 * screen.
	 */
	#paintDock(surface: Surface, width: number, height: number): { node: UiNode; block: Block }[] {
		const blocks = surface
			.dock()
			.map(node => ({ node, block: this.#paint(node, width, this.#dockFit.get(node)?.height) }));
		let total = blocks.reduce((sum, { block }) => sum + block.rows.length, 0);
		const fittable = (candidate: Block) => Boolean(candidate.covering || candidate.fittable);
		for (const placed of blocks) {
			const { node, block } = placed;
			const fit = this.#dockFit.get(node);
			// A block that is no longer fittable still drops a height remembered from when it was.
			if (!fittable(block) && fit === undefined) continue;
			// 0 when the rest of the dock fills the screen: a painter must draw nothing rather than a clipped row.
			const room = Math.max(0, height - (total - block.rows.length));
			if (fit === undefined ? block.rows.length <= room : room === fit.height && block === fit.block) continue;
			let next = block;
			if (fit !== undefined) {
				releasePaintTree(node);
				next = this.#paint(node, width);
				this.#dockFit.delete(node);
			}
			if (fittable(next) && next.rows.length > room) {
				releasePaintTree(node);
				next = this.#paint(node, width, room);
				this.#dockFit.set(node, { height: room, block: next });
			}
			total += next.rows.length - block.rows.length;
			placed.block = next;
		}
		return blocks;
	}

	/** History must be written again: the next frame prepares a replay (a batch not yet written is dropped). */
	#requestReplay(): void {
		this.#replay = true;
		this.#pending = undefined;
	}

	/**
	 * Committed blocks are a prefix of `main`. A block inserted above committed ones (or a reorder)
	 * breaks that: those become live again and history is replayed, so each is written once, in order.
	 */
	#checkFrontier(main: readonly UiNode[]): number {
		if (main === this.#frontierChecked) return this.#frontierStart;
		let start = 0;
		while (start < main.length && this.#committed.has(main[start]!)) start++;
		this.#frontierChecked = main;
		this.#frontierStart = start;
		let stray = false;
		for (let i = start; i < main.length; i++) if (this.#committed.delete(main[i]!)) stray = true;
		// History holds them in the order they were committed (the set's order).
		let i = 0;
		for (const node of this.#committed) if (main[i++] !== node) stray = true;
		if (stray) this.#requestReplay();
		return start;
	}

	/**
	 * A streaming head must still paint the rows it put in history first. Another width (a resize
	 * without replay) or a stable head that changed after all means history does not hold what the
	 * viewport continues: it is replayed.
	 */
	#checkEmitted(main: readonly UiNode[], start: number, width: number, rowWise: boolean): void {
		for (const [node, emitted] of this.#emitted) {
			// Its rows in history follow the committed ones: anything else (removed, or a block inserted
			// above it) puts history out of order.
			if (main[start] !== node) {
				this.#requestReplay();
				return;
			}
			const block = this.#paint(node, width);
			if (block === emitted.verified) continue;
			if (emitted.width !== width) {
				// A resize the driver does not replay (or not yet): history keeps the width it was written at,
				// and the record stays the one of that width (a burst back to it maps nothing).
				if (emitted.mapped?.width === width && emitted.mapped.block === block) continue;
				const mapped = remapEmitted(block.rows, emitted.rows, emitted.count);
				// Whole blocks went to history when the driver keeps it at its width: they map exactly, or the
				// block changed and history no longer holds what the viewport continues.
				if (!mapped.exact && !rowWise) {
					this.#requestReplay();
					return;
				}
				emitted.mapped = { width, block, count: mapped.count };
				continue;
			}
			if (!startsWith(block.rows, emitted.rows, emitted.count)) {
				this.#requestReplay();
				return;
			}
			emitted.verified = block;
		}
	}

	/**
	 * Share `capacity` rows among the live blocks `main[first + i]` (`live <= i < count`) whose rows
	 * overflow it, into `shown`: every active (unsettled) block keeps at least one row, the newest take
	 * the rest, settled blocks only what is left. When active blocks outnumber the rows the newest
	 * `capacity - 1` keep one each under a summary row; returns how many blocks that row stands for.
	 */
	#allocate(
		main: readonly UiNode[],
		first: number,
		live: number,
		count: number,
		capacity: number,
		shownRows: (i: number) => number,
		shown: number[],
	): number {
		const unsettled = this.#unsettled();
		const lo = lowerBound(unsettled, first + live);
		const hi = lowerBound(unsettled, first + count);
		// Active blocks with rows, newest first; one more than fit is enough to know a summary is due.
		const active: number[] = [];
		for (let u = hi - 1; u >= lo && active.length <= capacity; u--) {
			const i = unsettled[u]! - first;
			if (shownRows(i) > 0) active.push(i);
		}
		let summary = 0;
		if (active.length > capacity) {
			// The blocks it stands for: the older active ones that draw something. Only the newest of them
			// are painted to tell (as many as the screen has rows, at least 16); older ones count as drawing.
			const oldest = active[capacity - 2] ?? count;
			active.length = capacity - 1;
			let u = lowerBound(unsettled, first + oldest) - 1;
			for (let painted = 0; u >= lo && painted < Math.max(capacity, 16); u--, painted++) {
				if (shownRows(unsettled[u]! - first) > 0) summary++;
			}
			summary += u - lo + 1;
		}
		let left = capacity - (summary > 0 ? 1 : 0);
		let owed = active.length;
		for (let i = count - 1, k = 0; i >= live && left > 0; i--) {
			const kept = k < active.length && active[k] === i;
			if (kept) {
				k++;
				owed--;
			}
			const room = left - owed;
			if (room <= 0) {
				// Only the rows owed to older active blocks are left: go straight to the next one.
				if (k >= active.length) break;
				i = active[k]! + 1;
				continue;
			}
			if (!kept && !isSettled(main[first + i]!)) continue;
			const rows = shownRows(i);
			if (rows === 0) continue;
			shown[i] = Math.min(rows, room);
			left -= shown[i]!;
		}
		return summary;
	}

	#compose(): FramePlan {
		const split =
			this.workspace !== undefined &&
			!this.#flushing &&
			this.#workspace.split() &&
			!this.#surface.layer().some(isFullscreen);
		if (!split && this.#split.peek()) {
			this.clearHover();
			this.#workspace.pause();
		}
		this.#split.set(split);
		if (split) {
			return this.#workspace.paint(
				(pane, width, height) => this.#composeSurface(pane.mount.surface, width, height, pane),
				this.#options.theme(),
				this.#env.reduceMotion(),
			);
		}
		const width = Math.max(1, this.#driver.columns);
		const height = Math.max(1, this.#driver.rows);
		return this.#composeSurface(this.#surface, width, height);
	}

	#composeSurface(surface: Surface, width: number, height: number, pane?: WorkspacePane): FramePlan {
		const window = pane?.window ?? this.#workspace.main.window;
		const flush = this.#flushing;
		const hits: FrameHit[] = [];
		const covers: PointerCover[] = [];
		let cursor: Cell | null = null;

		// The shutdown flush writes the transcript inline: transient layers are no part of it.
		const layer = flush ? [] : surface.layer();
		const rail = pane?.mount.ansiRail;
		const railLayout = rail?.layout(width);
		const inset = railLayout?.inset ?? 0;
		const contentWidth = width - inset;
		const input: InputFrame = { layer, hits, covers, rail: railLayout };
		if ((pane ? pane.input : this.#inlineInput)?.layer !== layer) window.blurPointer();
		if (pane) pane.input = input;
		else this.#inlineInput = input;
		/** Draw a layer node over `rows` (centered, or at its `top`/`bottom` anchor). */
		const place = (rows: string[], node: UiNode): void => {
			// Modal sheets own the pointer everywhere, including their margins and non-interactive rows.
			const props = node.kind === "overlay" ? node.props() : undefined;
			if (props && "modal" in props && props.modal) {
				hits.length = 0;
				if (pane) cursor = null;
			}
			const overlayCols = node.kind === "overlay" ? overlayWidth(node, width) : width;
			const block = this.#paint(node, overlayCols);
			const anchor = layerAnchor(node);
			while (rows.length < Math.min(height, block.rows.length)) rows.unshift("");
			const top =
				anchor === "top"
					? 0
					: anchor === "bottom"
						? Math.max(0, rows.length - block.rows.length)
						: Math.max(0, Math.floor((rows.length - block.rows.length) / 2));
			const left = Math.max(0, Math.floor((width - overlayCols) / 2));
			if (window.painted)
				covers.push({
					top,
					bottom: top + block.rows.length,
					left,
					right: left + overlayCols,
					firstHit: hits.length,
				});
			const fullscreenSession = !flush && screen === "fullscreen";
			const restore =
				fullscreenSession && this.#options.images
					? maskOverlayImages(rows, top, block.rows.length, left, overlayCols, this.#options.images.rasterCell().w)
					: undefined;
			composite(rows, block, top, left, width, fullscreenSession, pane !== undefined);
			restore?.();
			if (block.cursor) cursor = { row: top + block.cursor.row, col: left + block.cursor.col };
			for (const hit of block.hits ?? []) hits.push({ hit, top, left });
		};
		const fullscreenAt = layer.findLastIndex(isFullscreen);
		const screen = this.#options.screen?.() ?? "inline";
		if (flush || !window.searchable) window.closeSearch();
		if (fullscreenAt !== -1) {
			window.hide();
			const block = this.#paint(layer[fullscreenAt]!, width, height);
			const rows = block.rows.slice(0, height);
			while (rows.length < height) rows.push("");
			cursor = block.cursor ?? null;
			for (const hit of block.hits ?? []) hits.push({ hit, top: 0, left: 0 });
			// Sheets opened over a fullscreen layer (a help sheet over an app) draw on top of it.
			for (const node of layer.slice(fullscreenAt + 1)) place(rows, node);
			// The normal screen stays as it was under the alternate one: the viewport keeps its place.
			this.#nextPin = this.#pin;
			return { viewport: [], cursor, fullscreen: rows };
		}
		if (screen === "fullscreen" && !flush) {
			const modal = layer.some(
				node => node.kind === "overlay" && (node.props() as { modal?: boolean }).modal === true,
			);
			if (modal) window.blurPointer();
			const session = window.paint(contentWidth, height, hits, !modal);
			const rows = session.rows;
			cursor = session.cursor;
			if (rail && railLayout && railLayout.width > 0) {
				const railWidth = railLayout.width;
				const block = this.#paint(rail.node, railWidth, height);
				const cut = railWidth - inset;
				const restore = this.#options.images
					? maskOverlayImages(rows, 0, rows.length, 0, cut, this.#options.images.rasterCell().w, inset)
					: undefined;
				for (let row = 0; row < rows.length; row++) {
					const base = rows[row]!;
					const prefix = padTo(normalizeRow(block.rows[row] ?? "", railWidth), railWidth);
					if (cut === 0) rows[row] = `${prefix}${base}`;
					else {
						const tail = sliceCells(base, cut, width - railWidth);
						const gap = Math.min(cut - sliceCells(base, 0, cut).width, width - railWidth - tail.width);
						rows[row] = `${prefix}${" ".repeat(Math.max(0, gap))}${tail.text}`;
					}
				}
				restore?.();
				for (const hit of hits) hit.left += inset;
				if (cursor) cursor = cursor.col + inset < railWidth ? null : { ...cursor, col: cursor.col + inset };
			}
			for (const node of layer) place(rows, node);
			// The normal screen stays as it was under the alternate one.
			this.#nextPin = this.#pin;
			return { viewport: [], cursor, fullscreen: rows };
		}
		// Decided by the first inline frame: a fullscreen layer leaves the normal screen as it was.
		const release = this.#releaseHeld;
		this.#releaseHeld = false;
		window.hide(!flush);

		const dock: Placed[] = [];
		let dockRows = 0;
		/** Dock rows drawn over the transcript (a completion popup): they take no room from `main`. */
		let covering = 0;
		for (const { block } of this.#paintDock(surface, width, height)) {
			dock.push({ block, top: dockRows, left: 0 });
			dockRows += block.rows.length;
			covering += Math.min(block.covering ?? 0, block.rows.length);
		}

		const appendDock = (rows: string[]): void => {
			const dockTop = rows.length;
			for (const { block, top } of dock) {
				const row = dockTop + top;
				for (let i = Math.max(0, -row); i < block.rows.length; i++) rows.push(block.rows[i]!);
				if (block.cursor && row + block.cursor.row >= 0)
					cursor = { row: row + block.cursor.row, col: block.cursor.col };
				for (const hit of block.hits ?? []) hits.push({ hit, top: row, left: 0 });
			}
		};
		// The committed prefix of main stays in history; the rest is live.
		const main = this.#surface.main();
		const start = this.#checkFrontier(main);
		const separator = this.#options.separator ?? (() => 1);
		// Whether a resize replays history at its new width (else blocks leave history whole: see below).
		const rowWise = this.#driver.replaysOnResize?.() ?? true;
		this.#checkEmitted(main, start, width, rowWise);
		const capacity = flush ? 0 : Math.max(0, height - dockRows + covering);
		// An unwritten batch is prepared again when anything that decided it changed: the geometry, the
		// blocks in `main`, or the rows of a block it painted (a replay it was stays owed).
		const offered = this.#pending;
		if (
			offered &&
			(offered.width !== width ||
				offered.capacity !== capacity ||
				offered.main !== main ||
				offered.blocks.some(
					(block, i) => block !== undefined && this.#paint(main[start + i]!, width).rows !== block.rows,
				) ||
				offered.replayed?.some((block, i) => this.#paint(main[i]!, width) !== block) ||
				(offered.replayed !== undefined &&
					(offered.remarked ?? false) !== (this.#options.replayHistoryMarks?.() ?? true)))
		) {
			this.#pending = undefined;
		}
		// A lost display gets the committed ledger back under a fresh id, followed by whatever retires
		// in the same frame; streaming heads start over (their stable rows go out again under pressure).
		let ledger: string[] | undefined;
		let ledgerLast: UiNode | undefined;
		const ledgerContent: UiNode[] = [];
		const ledgerBlocks: Block[] = [];
		let ledgerMarks: Map<object, HistoryRowMark> | undefined;
		let remark = false;
		if (this.#replay && !this.#pending) {
			this.#emitted.clear();
			this.#committed = new Set(main.slice(0, start));
			ledger = [];
			remark = this.#options.replayHistoryMarks?.() ?? true;
			for (let i = 0; i < start; i++) {
				const node = main[i]!;
				const block = this.#paint(node, width);
				ledgerBlocks.push(block);
				if (block.rows.length === 0) continue;
				if (ledgerLast) for (let n = separator(ledgerLast, node); n > 0; n--) ledger.push("");
				const mark = block.historyMark;
				if (remark && mark && mark.row < block.rows.length && !ledgerMarks?.has(mark.key)) {
					(ledgerMarks ??= new Map()).set(mark.key, {
						row: ledger.length + mark.row,
						before: mark.before,
						after: mark.after,
					});
				}
				for (const row of block.rows) ledger.push(row);
				ledgerContent.push(node);
				ledgerLast = node;
			}
		}
		const pending = this.#pending;
		const pendingHead = pending?.head;
		// Live main nodes are `main[first + i]`, `i < count`. A batch still being written to history
		// is not live; the blocks it writes are what the first live block is separated from.
		let first = start;
		let aboveLive = ledger
			? ledgerLast
			: pending
				? (pending.last ?? (pending.history.kind === "replay" ? undefined : this.#historyTail))
				: this.#historyTail;
		if (pending) {
			for (let i = 0; i < pending.nodes.length; i++) {
				if (pending.blocks[i]!.rows.length > 0) aboveLive = pending.nodes[i];
			}
			first += pending.nodes.length;
		}
		const count = main.length - first;
		// Live blocks are painted (and so watched) only as the frame needs them: from the tail up
		// until the viewport is full, plus what retires. Blocks scrolled out of view above it cannot
		// change this frame (see the retirement note below), so their changes schedule none.
		const blocks: (Block | undefined)[] = [];
		const skips: (number | undefined)[] = [];
		const leads: (number | undefined)[] = [];
		const blockAt = (i: number): Block => (blocks[i] ??= this.#paint(main[first + i]!, width));
		// Rows of a live block already in history (a streaming head), not repainted in the viewport.
		const skipAt = (i: number): number => {
			let skip = skips[i];
			if (skip === undefined) {
				const node = main[first + i]!;
				const emitted = this.#emitted.get(node);
				skip = skips[i] =
					pendingHead?.node === node
						? pendingHead.count
						: !emitted
							? 0
							: emitted.width === width
								? emitted.count
								: (emitted.mapped?.count ?? emitted.count);
			}
			return skip;
		};
		// Blank rows separating a live block from the non-empty block above it (none once its head
		// is in history: that write carried them).
		const leadAt = (i: number): number => {
			let lead = leads[i];
			if (lead === undefined) {
				lead = 0;
				const node = main[first + i]!;
				const written = pendingHead?.node === node || this.#emitted.has(node);
				if (blockAt(i).rows.length > 0 && skipAt(i) === 0 && !written) {
					let above = aboveLive;
					for (let j = i - 1; j >= 0; j--) {
						if (blockAt(j).rows.length > 0) {
							above = main[first + j];
							break;
						}
					}
					if (above) lead = separator(above, main[first + i]!);
				}
				leads[i] = lead;
			}
			return lead;
		};
		/** Rows a live block adds to the viewport: its rows not in history, after its lead. */
		const shownRows = (i: number): number => {
			const shown = Math.max(0, blockAt(i).rows.length - skipAt(i));
			return shown > 0 ? shown + leadAt(i) : 0;
		};
		// `boundary`: the last live block whose rows and those of every block after it overflow the
		// viewport (-1 when the whole live tail fits). Rows from `i` to the end exceed the capacity
		// exactly when `i <= boundary`: retirement asks nothing else of the blocks above it.
		// The shutdown flush retires every live block, settled or not (frozen as it is now).
		let boundary = flush ? count - 1 : -1;
		for (let i = count - 1, rows = 0; !flush && i >= 0; i--) {
			rows += shownRows(i);
			if (rows > capacity) {
				boundary = i;
				break;
			}
		}
		// Retire the settled prefix only while the live tail does not fit.
		let live = 0;
		let history: FramePlan["history"];
		// A settled block is final once painted with no image still being prepared: rows of a pending
		// image written to history now would stay blank, for history is never painted again.
		const final = (i: number): boolean => {
			if (!isSettled(main[first + i]!)) return false;
			blockAt(i);
			return !this.#options.images?.pending?.();
		};
		if (pending) {
			history = pending.history;
		} else if (boundary >= 0 || ledger) {
			const retired: UiNode[] = [];
			const content = ledgerContent;
			const rows: string[] = ledger ?? [];
			let last = ledgerLast;
			let marked = ledgerMarks;
			// Where the rows of a block this batch continues end in it (0: it continues none): its
			// earlier rows went out with an earlier batch, so an anchored image spanning that seam
			// has its first rows only where the screen still holds them (dropped below).
			let carriedEnd = 0;
			let originalRows: (string | undefined)[] | undefined;
			const appendRows = (block: Block, from: number, to: number): void => {
				const mark = block.historyMark;
				if (
					mark &&
					mark.row >= from &&
					mark.row < to &&
					(remark || !this.#marked.has(mark.key)) &&
					!marked?.has(mark.key)
				) {
					(marked ??= new Map()).set(mark.key, {
						row: rows.length + mark.row - from,
						before: mark.before,
						after: mark.after,
					});
				}
				for (let i = from; i < to; i++) rows.push(block.rows[i]!);
			};
			/** Move the rest of block `live` into history: it is committed with the batch. */
			const retireWhole = (): void => {
				const node = main[first + live]!;
				const block = blockAt(live);
				const skip = skipAt(live);
				retired.push(node);
				if (block.rows.length > skip) {
					content.push(node);
					// The separator may depend on whether the block above retires (it just did, in this batch).
					leads[live] = undefined;
					for (let i = leadAt(live); i > 0; i--) rows.push("");
					appendRows(block, skip, block.rows.length);
					if (skip > 0) carriedEnd = rows.length;
				}
				if (block.rows.length > 0) last = node;
				this.#retiring.add(node);
				live++;
			};
			// Settled blocks whose every row must leave retire whole; the shutdown flush retires everything.
			while (live < count && (flush || (live < boundary && final(live)))) retireWhole();
			leads[live] = undefined;
			// The block the room ends in gives up only the rows that would scroll away: all of a settled
			// block's rows are final, a streaming one offers its stable head. The rest stays live (a
			// settled block still repaints them: a tool card collapses below the rows already in history).
			// A driver that keeps history at its old width on a resize (`preserve`, in-place) gets whole
			// blocks and whole stable heads when content overflows, which map exactly to the new width.
			let head: PendingBatch["head"];
			if (!flush && live < count && live <= boundary) {
				const node = main[first + live]!;
				const block = blockAt(live);
				const skip = skipAt(live);
				const settled = final(live);
				const stable = settled ? block.rows.length : block.stable;
				if (stable !== undefined && stable > skip) {
					let liveRows = 0;
					for (let i = live; i < count; i++) liveRows += shownRows(i);
					// Only the pressure: the separator written with the first rows relieves it too (it may
					// alone; the block's rows then stay live).
					const lead = leadAt(live);
					const overflow = Math.max(0, liveRows - capacity - lead);
					const take = overflow === 0 ? 0 : rowWise ? Math.min(stable - skip, overflow) : stable - skip;
					if (settled && skip + take >= block.rows.length) retireWhole();
					else if (take > 0 || lead > 0) {
						for (let i = lead; i > 0; i--) rows.push("");
						const stop = Math.min(skip + take, block.rows.length);
						appendRows(block, skip, stop);
						if (skip > 0) carriedEnd = rows.length;
						if (stop > skip) content.push(node);
						head = { node, rows: block.rows, count: stop };
						skips[live] = stop;
						leads[live] = 0;
						last = node;
					}
				}
			}
			// The screen rows above where this batch is written (the viewport's top before it): an
			// anchored image carried over from an earlier batch draws over its own rows only while
			// they reach that far down — past the top row its cursor-up clamps there and the image
			// lands over rows that are not its own. A pin of another size leaves nothing to reach.
			if (carriedEnd > 0) {
				dropCutImages(rows, 0, carriedEnd, screenAbove(this.#pin, width, height), (row, original) => {
					(originalRows ??= [])[row] = original;
				});
			}
			if (rows.length > 0 || ledger) {
				history = {
					id: this.#nextHistoryId++,
					rows,
					...(ledger ? { kind: "replay" } : {}),
					...(originalRows ? { originalRows } : {}),
					...(marked ? { marks: [...marked.values()] } : {}),
				};
				this.#pending = {
					history,
					...(remark ? { remarked: true } : {}),
					...(ledger ? { replayed: ledgerBlocks } : {}),
					nodes: retired,
					main,
					blocks,
					content,
					...(marked ? { marked } : {}),
					...(head ? { head } : {}),
					last,
					width,
					capacity,
				};
			} else {
				// Nothing to write: the blocks stay live (committed with the next batch that has rows).
				leads[live] = undefined;
			}
			this.#retiring.clear();
		}

		// Rows each live block shows. A live tail that fits shows whole; a taller one is allocated.
		const shown: number[] = [];
		let summary = 0;
		if (capacity > 0 && live < count) {
			let from = count;
			let used = 0;
			while (from > live && used < capacity) used += shownRows(--from);
			if (used <= capacity && from === live) {
				for (let i = live; i < count; i++) shown[i] = shownRows(i);
			} else {
				summary = this.#allocate(main, first, live, count, capacity, shownRows, shown);
			}
		}
		const viewport: string[] = [];
		/** Viewport rows of a block whose head is in history right above the viewport: its images may reach up there. */
		let joinedEnd = 0;
		if (summary > 0) {
			const theme = this.#options.theme();
			viewport.push(truncate(theme.fg("dim", `⋯ ${summary} more running`), width, ""));
		}
		for (let i = live; i < count; i++) {
			const rows = shown[i] ?? 0;
			if (rows <= 0) continue;
			let block = blockAt(i);
			// The first block row shown: past the rows in history, and past what the allocation cuts.
			let from = skipAt(i);
			const content = block.rows.length - from;
			let lead = 0;
			if (rows >= content) lead = rows - content;
			else if (from === 0) {
				// Less room than the block takes: painted at that height (a tool's compact look), else its tail.
				block = this.#paint(main[first + i]!, width, rows);
				from = Math.max(0, block.rows.length - rows);
			} else from = block.rows.length - rows;
			for (; lead > 0; lead--) viewport.push("");
			const start = viewport.length;
			const top = start - from;
			for (let row = from; row < block.rows.length; row++) viewport.push(block.rows[row]!);
			// Block rows above `from` sit right above it only when they are in history and the block opens the
			// viewport; how many are still on screen is known once the viewport is placed (below).
			if (start === 0 && from === skipAt(i)) joinedEnd = viewport.length;
			else dropCutImages(viewport, start);
			if (block.cursor && block.cursor.row >= from && this.#surface.focused())
				cursor = { row: top + block.cursor.row, col: block.cursor.col };
			for (const hit of block.hits ?? []) if (hit.row >= from) hits.push({ hit, top, left: 0 });
		}
		const clipped = Math.max(0, viewport.length - capacity);
		if (clipped > 0) {
			viewport.splice(0, clipped);
			dropCutImages(viewport, 0);
			joinedEnd = 0;
			if (cursor) cursor = cursor.row >= clipped ? { row: cursor.row - clipped, col: cursor.col } : null;
			for (const entry of hits) (entry as { top: number }).top -= clipped;
		}
		// Once the viewport reached the bottom of the screen it keeps its height there when its content
		// shrinks: blank rows between the live main rows and the dock (no live rows: retirement and
		// allocation never count them) hold the dock at the bottom. A surface that stops holding its dock
		// (`holdDock`) lets it rise instead: the viewport keeps its top and the rows below it go blank.
		/** Screen rows under the viewport and its dock: a sheet anchors to the screen, so it may draw there. */
		let free = 0;
		if (!flush) {
			const pin = this.#pin;
			const resized = !pin || pin.width !== width || pin.height !== height;
			const replay = history?.kind === "replay";
			const fresh = resized || replay;
			const below = fresh ? 0 : pin.below;
			const written = history ? history.rows.length : 0;
			const natural = viewport.length + dockRows;
			// An internal replay starts at row zero. Keep a dock that already reached the bottom
			// there even if the replacement transcript is short, unless the replay releases it (a dismissed
			// panel). A display reset discards the pin.
			// A replay this frame already owes releases the dock itself.
			if (release && replay) this.#unpin = true;
			const pinned = !resized && pin.bottom && (!replay || (dockRows > 0 && !this.#unpin));
			const bottom = pinned || below + written + natural >= height;
			// History written under a viewport at the bottom scrolls it: the rows it covered shrink by as much.
			const holding = this.#surface.holdDock?.() ?? true;
			const hold = pinned && holding ? Math.min(height, (replay ? height : pin.rows) - written) : 0;
			if (bottom && dockRows > 0) {
				// Rows a dismissed panel vacated would stay blank until something grows into them:
				// replaying history moves the dock up against the transcript instead.
				if (release && !replay && viewport.length + dockRows < hold) {
					this.#requestReplay();
					this.#unpin = true;
					this.requestRender();
				}
				while (viewport.length + dockRows < hold) viewport.push("");
			}
			// The rows from the viewport's top down: a shrunk viewport keeps its top (only a held dock pads it down).
			const held = !fresh && pin.bottom ? Math.min(height, pin.span - written) : 0;
			const span = Math.max(viewport.length + dockRows, held);
			free = bottom
				? span - (viewport.length + dockRows)
				: Math.max(0, height - (below + written) - (viewport.length + dockRows));
			this.#nextPin = {
				width,
				height,
				below: below + written,
				bottom,
				reachedBottom: (bottom && dockRows > 0) || (pin?.reachedBottom ?? false),
				rows: viewport.length + dockRows,
				span,
			};
			if (joinedEnd > 0) dropCutImages(viewport, 0, joinedEnd, screenAbove(this.#nextPin, width, height));
		} else if (joinedEnd > 0) dropCutImages(viewport, 0, joinedEnd);
		const dockTop = viewport.length;
		appendDock(viewport);
		// Covering dock rows hide the live rows they draw over (still live: they come back when it closes).
		const hidden = covering > 0 ? Math.min(dockTop, viewport.length - height) : 0;
		if (hidden > 0) {
			viewport.splice(0, hidden);
			dropCutImages(viewport, 0, dockTop - hidden);
			if (cursor) cursor = cursor.row >= hidden ? { row: cursor.row - hidden, col: cursor.col } : null;
			for (const entry of hits) (entry as { top: number }).top -= hidden;
		}

		if (layer.length > 0) for (; free > 0; free--) viewport.push("");
		for (const node of layer) place(viewport, node);
		return { ...(history ? { history } : {}), viewport, cursor };
	}

	/** Copy selected fullscreen transcript text. False leaves the key available to the focused widget. */
	copySelection(): boolean {
		return this.#activeWindow.copySelection();
	}

	/** Adjust an existing selection without stealing navigation from the composer when none is active. */
	extendSelection(direction: SelectionMotion): boolean {
		return this.#activeWindow.extendSelection(direction);
	}

	#regions(surface: Surface): UiNode[] {
		return [...surface.layer(), ...surface.dock(), ...surface.main()];
	}

	#widgetContext(path: readonly UiNode[], surface: Surface, paneId: string): WidgetContext {
		return widgetContext(path, {
			focus: next => surface.focus(next),
			pageRows: Math.max(1, (this.#split.peek() ? this.#workspace.bodyHeight(paneId) : this.#driver.rows) - 2),
		});
	}

	/** Route `event` as if the terminal sent it (no interception). */
	dispatch(event: InputEvent): void {
		this.#routeInput(event, false);
	}

	#routeInput(event: InputEvent, intercept: boolean): void {
		if (!this.#running && this.#options.screen?.() === "fullscreen") return;
		if (event.type === "focus") {
			// A focus-in can arrive over a page or during a live screen-mode switch.
			this.#pointerFocused = event.focused;
			if (!event.focused && this.#activeWindow.painted) this.clearHover();
		} else if (event.type === "mouse" && this.#activeWindow.painted && !this.#acceptsMouse(event.mouse)) return;
		this.#onInput(event, intercept);
	}

	/**
	 * Fullscreen takes pointer input only while focused, except the wheel: terminals and multiplexers
	 * (e.g. Herdr) deliver it to the pane under the pointer regardless of keyboard focus, and it
	 * carries no gesture state a lost release could strand.
	 */
	#acceptsMouse(mouse: MouseEvent): boolean {
		if (this.#options.screen?.() !== "fullscreen") return false;
		return this.#pointerFocused || (mouse.action === "press" && mouse.button.startsWith("wheel-"));
	}

	#onInput(event: InputEvent, intercept: boolean, origin?: { id: string; pane?: WorkspacePane }): void {
		batch(() => {
			const workspace = this.workspace;
			const split = this.#split.peek() && !!workspace;
			let id = origin?.id ?? (split ? workspace.active() : "main");
			let pane = origin ? origin.pane : split ? workspace.pane(id) : undefined;
			if (origin && (!this.#running || (pane && workspace?.pane(id) !== pane))) return;
			if (split && !origin && event.type === "mouse") {
				const screenRow = this.#driver.viewportRow ? this.#driver.viewportRow(event.mouse.row) : event.mouse.row;
				const target = screenRow === null ? undefined : workspace.pointer({ ...event.mouse, row: screenRow });
				const nextRail = target?.pane.mount.ansiRail;
				if (this.#pointerRail !== nextRail) this.#pointerRail?.leave();
				this.#pointerRail = nextRail;
				if (!target) {
					if (event.mouse.action === "release") workspace.endPointer();
					this.#hover.set(null);
					return;
				}
				({ id, pane } = target);
				event = { type: "mouse", mouse: target.mouse };
			}
			if (event.type === "focus" && !event.focused) this.clearHover();
			const mount = pane?.mount ?? this.#options;
			const { surface } = mount;
			const window = pane?.window ?? this.#workspace.main.window;
			const searchEvent =
				event.type === "mouse" && pane?.input?.rail
					? { type: "mouse" as const, mouse: { ...event.mouse, col: event.mouse.col - pane.input.rail.inset } }
					: event;
			if (window.searchInput(searchEvent)) return;
			if (split && !origin && event.type === "key" && workspace.key(event.key)) return;
			if (intercept && mount.intercept?.(event, () => this.#onInput(event, true, { id, pane }))) return;
			// ANSI panes share the host terminal. A reply to a host clipboard read
			// can arrive after focus moved to a pane that has no OSC reader.
			if (intercept && id !== "main" && event.type === "osc" && event.raw.startsWith("\x1b]5522;")) {
				this.#onInput(event, true, { id: "main" });
				return;
			}
			switch (event.type) {
				case "key": {
					const focused = surface.focused();
					const path = focused ? pathTo(this.#regions(surface), focused) : [];
					if (bubbleKey(path, event.key)) break;
					if (
						focused &&
						path.length > 0 &&
						widgetFor(focused)?.key?.(focused, event.key, this.#widgetContext(path, surface, id))
					)
						break;
					mount.onKey?.(event.key);
					break;
				}
				case "paste": {
					const focused = surface.focused();
					const path = focused ? pathTo(this.#regions(surface), focused) : [];
					if (bubblePaste(path, event.paste)) break;
					if (focused) widgetFor(focused)?.paste?.(focused, event.paste, this.#widgetContext(path, surface, id));
					break;
				}
				case "mouse":
					if (pane) this.#workspace.invalidate(id);
					this.#onMouse(event.mouse, surface, id, pane);
					break;
				default:
					break;
			}
		});
		this.requestRender();
	}

	#onMouse(mouse: MouseEvent, surface: Surface, id: string, pane?: WorkspacePane): void {
		const input = pane ? pane.input : this.#inlineInput;
		if (!input || surface.layer() !== input.layer) {
			if (pane) {
				pane.window.blurPointer();
				this.#hover.set(null);
			} else this.clearHover();
			return;
		}
		const viewportRow = !pane && this.#driver.viewportRow ? this.#driver.viewportRow(mouse.row) : mouse.row;
		if (viewportRow === null) {
			this.clearHover();
			return;
		}
		const window = pane?.window ?? this.#workspace.main.window;
		const pointer = window.wheel ? window : undefined;
		const contentMouse = input.rail ? { ...mouse, col: mouse.col - input.rail.inset } : mouse;
		if (pointer?.capturePointer(contentMouse, viewportRow)) return;
		const leftPress = mouse.action === "press" && mouse.button === "left";
		if (!input.layer.length && input.rail?.width && pane?.mount.ansiRail?.pointer(mouse, input.rail.width)) {
			if (leftPress) pointer?.resetPointer();
			this.#hover.set(null);
			return;
		}
		const cover =
			pointer &&
			input.covers.findLast(
				rect =>
					viewportRow >= rect.top && viewportRow < rect.bottom && mouse.col >= rect.left && mouse.col < rect.right,
			);
		const firstHit = cover ? cover.firstHit : 0;
		// Unfocused, only wheel reports reach here and no motion follows, so a hover they set would stick.
		if (this.#pointerFocused || !window.painted) this.#trackHover(input.hits, viewportRow, mouse.col, firstHit);
		for (let i = input.hits.length - 1; i >= firstHit; i--) {
			const { hit, top, left } = input.hits[i]!;
			const row = viewportRow - top - hit.row;
			const col = mouse.col - left - hit.col;
			if (row < 0 || col < 0 || row >= hit.height || col >= hit.width) continue;
			const path = pathTo(this.#regions(surface), hit.node);
			if (path.length === 0) continue;
			const widget = widgetFor(hit.node);
			if (widget?.mouse?.(hit.node, mouse, { row, col }, this.#widgetContext(path, surface, id), hit)) {
				if (leftPress) pointer?.resetPointer();
				return;
			}
			if (leftPress && hit.act) {
				pointer?.resetPointer();
				bubbleEvent(path, { type: "action", key: keypathOf(path), act: hit.act, mods: mouse.mods });
				return;
			}
			if (leftPress && hit.item !== undefined) {
				pointer?.resetPointer();
				bubbleEvent(path, { type: "select", key: keypathOf(path), item: hit.item });
				return;
			}
		}
		if (!pointer || cover) return;
		if (!input.layer.length && mouse.action === "press" && mouse.button === "right") {
			if (pointer.copySelection()) pointer.resetPointer();
			else (pane ?? this.#workspace.main).mount.onPasteRequest?.();
			return;
		}
		pointer.pointerInput(contentMouse, viewportRow);
	}

	/** Point the hover state at the topmost hit under the pointer (painters band it via `cx.hovered`). */
	#trackHover(hits: readonly FrameHit[], viewportRow: number, column: number, firstHit: number): void {
		let next: PointerHover | null = null;
		for (let i = hits.length - 1; i >= firstHit; i--) {
			const { hit, top, left } = hits[i]!;
			const row = viewportRow - top - hit.row;
			const col = column - left - hit.col;
			if (row < 0 || col < 0 || row >= hit.height || col >= hit.width) continue;
			next = {
				node: hit.node,
				...(hit.item === undefined ? {} : { item: hit.item }),
				...(hit.act === undefined ? {} : { act: hit.act }),
			};
			break;
		}
		const current = this.#hover.peek();
		if (current?.node === next?.node && current?.item === next?.item && current?.act === next?.act) return;
		this.#hover.set(next);
	}

	/** Forget the hit under the pointer (pointer tracking went off: no report would ever clear it). */
	clearHover(): void {
		if (this.#activeWindow.blurPointer()) this.requestRender();
		this.#workspace.endPointer();
		this.#pointerRail?.leave();
		this.#pointerRail = undefined;
		if (this.#hover.peek() !== null) this.#hover.set(null);
	}

	/** The paint environment (for previews rendering through the same caches). */
	get environment(): PaintEnvironment {
		return this.#env;
	}

	/** Whether any `main` rows reached terminal history (committed blocks or a streaming head). */
	get wroteHistory(): boolean {
		return this.#committed.size > 0 || this.#emitted.size > 0;
	}

	/** Whether a fullscreen transcript window is on screen and follows the tail (false while scrolled back). */
	get following(): boolean {
		return this.#workspace.main.window.following;
	}
}
