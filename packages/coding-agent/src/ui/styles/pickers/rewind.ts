/**
 * Rewind's terminal look (the `omp.rewind.bar` row): the transcript
 * selectors' screen (`./transcript-view`) headed `↶ Rewind · pick the point
 * to continue from`, the outlined turn boxed in the accent, then the counter
 * and key hints (after the filter field while filtering).
 *
 * A turn with sibling branches splits the rest of the branch into columns,
 * one per branch (the current path first) under a `⑂ n/m · label` head; the
 * column ←/→ moved into has the accent head.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { sheetHit } from "@oh-my-pi/pi-tui/term/painters/picker";
import { TranscriptRows } from "@oh-my-pi/pi-tui/term/transcript-rows";
import { defineRoleWidget, nodeState } from "@oh-my-pi/pi-tui/term/widgets";
import { sliceCells, truncate } from "@oh-my-pi/pi-tui/text/width";
import { expandKeyLabel, keyLabel } from "../../keys/hints";
import { bindingGlyph, selectNavGlyphs, termOf } from "../panels/common";
import { caretField } from "./common";
import {
	type Lane,
	type LaneItem,
	type LaneViewport,
	laneRows,
	transcriptScreen,
	wheelTranscriptView,
} from "./transcript-view";

/** The blocks of a turn are built only when its rows are requested. */
export type RewindLookTurn = Pick<LaneItem, "blocks" | "outlined"> & { readonly id: string };

/** One branch of a fork, drawn as a column. */
export type RewindLookColumn = {
	/** What the head names the branch by (`current` for the current path). */
	readonly label: string;
	/** The column ←/→ moved into. */
	readonly active: boolean;
	readonly turns: readonly RewindLookTurn[];
};

/** The look's term facts. */
export type RewindLookTerm = {
	/** Turns drawn across the whole width. */
	readonly turns: readonly RewindLookTurn[];
	/** Branches diverging after `turns`, side by side; none when the outlined turn has no siblings. */
	readonly columns: readonly RewindLookColumn[];
	/** Shown instead of the turns (a filter matching nothing). */
	readonly empty?: string;
	readonly counter: { readonly t: string; readonly s: string };
	readonly filter?: { readonly text: string; readonly cursor: number };
	/** What ←/→ move between: user turns, or a fork's branches. */
	readonly sideLabel: string;
	/** Older turns are not drawn yet (`a` draws them). */
	readonly truncated: boolean;
	/** Screen rows when the layer allots no height. */
	readonly rows?: number;
	readonly selection: string;
	readonly expanded: boolean;
	setPaintContext(cx: PaintContext): void;
};

/** Cells between branch columns. */
const COLUMN_GAP = 2;
/** Narrowest branch column. */
const MIN_COLUMN = 24;

/** Cached without the outline, which adds two rows when selection reaches this turn. */
interface TurnExtent {
	readonly rows: number;
	readonly trailing: number;
}

/** Off-screen turns count as one row until their first paint at this width. */
function virtualLane(
	cx: PaintContext,
	turns: readonly RewindLookTurn[],
	width: number,
	measured: Map<string, TurnExtent>,
): LaneViewport {
	const active = turns.findIndex(turn => turn.outlined);
	const index = new TranscriptRows(
		turns.map(turn => {
			const extent = measured.get(turn.id);
			return turn.outlined ? (extent?.rows ?? 1) + 2 : extent?.rows;
		}),
		1,
	);
	return {
		get length() {
			return index.end;
		},
		get outline(): LaneViewport["outline"] {
			if (active < 0) return undefined;
			const trailing = measured.get(turns[active]!.id)?.trailing ?? 0;
			return [index.start(active), index.start(active + 1) - trailing];
		},
		slice(start, end) {
			const first = index.find(start);
			if (first >= turns.length) return [];
			const skip = start - index.start(first);
			const rows: string[] = [];
			for (let i = first; i < turns.length && rows.length < end - start; i++) {
				const turn = turns[i]!;
				const painted = laneRows(cx, [turn], width, "accent");
				const length = painted.rows.length;
				index.set(i, length);
				let last = painted.outline?.[1] ?? length;
				if (!painted.outline) while (last > 0 && painted.rows[last - 1]!.trim() === "") last--;
				measured.set(turn.id, { rows: length - (turn.outlined ? 2 : 0), trailing: length - last });
				const from = i === first ? skip : 0;
				rows.push(...painted.rows.slice(from, from + end - start - rows.length));
			}
			return rows;
		},
	};
}

/** Only the branch columns intersecting the horizontal window draw their rows. */
function forkRows(
	cx: PaintContext,
	columns: readonly RewindLookColumn[],
	width: number,
	measured: Map<string, TurnExtent>,
): LaneViewport {
	const theme = cx.theme;
	const count = columns.length;
	const column = Math.max(MIN_COLUMN, Math.floor((width - COLUMN_GAP) / 2));
	const gap = " ".repeat(COLUMN_GAP);
	const activeIndex = columns.findIndex(branch => branch.active);
	const stride = column + COLUMN_GAP;
	const total = count * stride - COLUMN_GAP;
	const center = Math.max(0, Math.floor((width - column) / 2));
	const offset = Math.max(0, Math.min(activeIndex * stride - center, total - width));
	const first = Math.floor(offset / stride);
	const last = Math.ceil((offset + width) / stride);
	const shown = columns.slice(first, last);
	const join = (cells: readonly string[]): string =>
		sliceCells(cells.map(cell => truncate(cell, column, "", true)).join(gap), offset - first * stride, width).text;
	const heads = shown.map(
		(branch, index) =>
			` ${theme.style(branch.active ? "accent" : "dim", `${theme.symbols.icon("branch")} ${first + index + 1}/${count}${theme.symbols.symbol("sep.dot")}${branch.label}`)}`,
	);
	const lanes = shown.map(branch => virtualLane(cx, branch.turns, column, measured));
	const header = [join(heads), ""];
	return {
		get length() {
			return header.length + Math.max(...lanes.map(lane => lane.length));
		},
		get outline(): LaneViewport["outline"] {
			const active = lanes[activeIndex - first]?.outline;
			return active && [active[0] + header.length, active[1] + header.length];
		},
		slice(start, end) {
			const rows = header.slice(start, end);
			const from = Math.max(0, start - header.length);
			const to = end - header.length;
			if (to <= from) return rows;
			const windows = lanes.map(lane => lane.slice(from, to));
			const size = Math.min(to - from, Math.max(this.length - header.length - from, 0));
			for (let row = 0; row < size; row++) rows.push(join(windows.map(window => window[row] ?? "")));
			return rows;
		},
	};
}

function paintRewind(node: UiNode, cx: PaintContext): Block {
	const term = termOf<RewindLookTerm>(node);
	const theme = cx.theme;
	const width = cx.width;
	if (!term.turns || !term.columns || !term.counter || !term.sideLabel || !term.setPaintContext || width < 8)
		return { rows: [] };
	term.setPaintContext(cx);
	const counter = theme.style(term.counter.s, term.counter.t);
	const steps = `${selectNavGlyphs(theme)} step  ${keyLabel(theme, "left")}/${keyLabel(theme, "right")} ${term.sideLabel}`;
	const rewind = `${keyLabel(theme, "enter")} rewind`;
	const cancel = bindingGlyph("tui.select.cancel", "escape", theme);
	const earlier = term.truncated ? `  ${keyLabel(theme, "a")} earlier turns` : "";
	const hints = term.filter
		? `${steps}  ${rewind}  ${cancel} show all`
		: `${steps}  ${keyLabel(theme, "f")} filter  ${rewind}${earlier}  ${expandKeyLabel(theme)} expand  ${cancel} cancel`;
	const status = `${counter}  ${theme.style("dim", hints)}`;
	const footer = term.filter
		? `${caretField(theme, ` ${theme.style("accent", "filter:")} `, term.filter.text, term.filter.cursor, width)}  ${status}`
		: ` ${status}`;

	let body: Lane | LaneViewport;
	if (term.empty !== undefined) body = { rows: [theme.style("muted", `  ${term.empty}`)] };
	else {
		const state = nodeState(node, "rewind.measurements", () => ({
			width,
			expanded: term.expanded,
			full: new Map<string, TurnExtent>(),
			column: new Map<string, TurnExtent>(),
		})).peek();
		if (state.width !== width || state.expanded !== term.expanded) {
			state.width = width;
			state.expanded = term.expanded;
			state.full.clear();
			state.column.clear();
		}
		const lane = virtualLane(cx, term.turns, width - 1, state.full);
		body = lane;
		if (term.columns.length > 0) {
			const fork = forkRows(cx, term.columns, width - 1, state.column);
			body = {
				get length() {
					return lane.length + fork.length;
				},
				get outline(): LaneViewport["outline"] {
					const outline = fork.outline;
					return outline && [lane.length + outline[0], lane.length + outline[1]];
				},
				slice(start, end) {
					const prefix = lane.slice(start, end);
					const offset = lane.length;
					return end <= offset ? prefix : [...prefix, ...fork.slice(Math.max(0, start - offset), end - offset)];
				},
			};
		}
	}
	const head = ` ${theme.symbols.icon("rewind")} ${theme.style("strong", "Rewind")}${theme.symbols.symbol("sep.dot")}${theme.style("dim", "pick the point to continue from")}`;
	const screen = transcriptScreen(node, cx, { head, body, footer, rows: term.rows, selection: term.selection });
	return { ...screen, hits: [sheetHit(node, width, screen.rows.length)] };
}

defineRolePainter("row", "omp.rewind.bar", paintRewind);
defineRoleWidget("row", "omp.rewind.bar", {
	mouse(node, mouse) {
		if (mouse.action !== "press" || (mouse.button !== "wheel-up" && mouse.button !== "wheel-down")) return false;
		wheelTranscriptView(node, mouse.button === "wheel-up" ? -1 : 1);
		return true;
	},
});
