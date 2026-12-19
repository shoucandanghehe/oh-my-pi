import type { TernPaneMove, TernPanePlacement, TernSplitPane } from "./tern-panes";

export interface Extent {
	columns: number;
	rows: number;
}

export interface CellSize {
	w: number;
	h: number;
}

// Leave room for a transcript above the composer, status and extension widgets.
const MIN_COLUMNS = 48;
const MIN_ROWS = 14;
const TARGET_ASPECT = 1.6;
// Split dimensions exclude Tern's divider and padding (observed: five columns
// or two rows). Within that uncertainty keep the axis to avoid flipping back.
const DIVIDER_ALLOWANCE_ROWS = 3;

/** Equal-sized lanes of stacked panes. Main can share its lane with one other pane. */
export class SplitLayout {
	#wide: boolean;
	readonly #lanes: number[][];
	#extent: Extent;
	#aboveMain?: number;

	constructor(
		readonly main: number,
		extent: Extent,
		readonly cell: CellSize,
	) {
		this.#extent = { columns: extent.columns, rows: extent.rows };
		this.#lanes = [[main]];
		this.#wide = this.#targetWide;
	}

	get #targetWide(): boolean {
		const difference = this.#extent.columns * this.cell.w - this.#extent.rows * this.cell.h;
		const allowance = (this.#lanes.length - 1) * DIVIDER_ALLOWANCE_ROWS * this.cell.h;
		if (allowance && Math.abs(difference) <= allowance) return this.#wide;
		return difference >= 0;
	}

	get agents(): readonly number[] {
		return this.#lanes.flat().slice(1);
	}

	/** Reconstruct the whole workspace from the split sizes, not just Main's shrinking rectangle. */
	measure(panes: readonly TernSplitPane[]): boolean {
		const sizes = new Map<number, TernSplitPane>();
		for (const pane of panes) {
			if (pane.shown && pane.columns && pane.rows) sizes.set(pane.block, pane);
		}
		const above = this.#aboveMain === undefined ? undefined : sizes.get(this.#aboveMain);
		if (this.#aboveMain !== undefined && !above) return false;
		// Tern publishes the new tree before all PTYs catch up. A lane has one
		// width, and a stack (minus its dividers) cannot exceed an unsplit lane.
		let fullDepth: number | undefined;
		let across = 0;
		let along = 0;
		for (const lane of this.#lanes) {
			let width = 0;
			let depth = 0;
			for (const block of lane) {
				const pane = sizes.get(block);
				if (!pane) return false;
				const rows = pane.rows + (block === this.main ? (above?.rows ?? 0) : 0);
				const span = this.#wide ? pane.columns : rows;
				if (width && width !== span) return false;
				width = span;
				depth += this.#wide ? rows : pane.columns;
			}
			if (lane.length === 1 && !(this.#wide && above && lane[0] === this.main)) {
				if (fullDepth !== undefined && fullDepth !== depth) return false;
				fullDepth = depth;
			}
			across += width;
			along = Math.max(along, depth);
		}
		if (fullDepth !== undefined && along > fullDepth) return false;
		this.#extent = this.#wide ? { columns: across, rows: along } : { columns: along, rows: across };
		return true;
	}

	#limits(wide: boolean) {
		const columns = Math.floor(this.#extent.columns / MIN_COLUMNS);
		const rows = Math.floor(this.#extent.rows / MIN_ROWS);
		return wide ? { lanes: columns, depth: rows } : { lanes: rows, depth: columns };
	}

	get capacity(): number {
		const { lanes, depth } = this.#limits(this.#targetWide);
		return Math.max(0, (lanes - 1) * depth + Math.min(2, depth) - 1);
	}

	/** Prefer nearly rectangular tiles, keeping Main whole while the other lanes fit a pair. */
	#sizes(count: number): number[] {
		if (count === 1) return [1];
		const { lanes, depth } = this.#limits(this.#wide);
		const canShare = this.#aboveMain === undefined && depth >= 2;
		if (lanes < 2 && count === 2 && canShare) return [2];
		const aspect = (this.#extent.columns * this.cell.w) / (this.#extent.rows * this.cell.h);
		const ratio = this.#wide ? aspect / TARGET_ASPECT : TARGET_ASPECT / aspect;
		const ideal = Math.round(Math.sqrt(count * ratio));
		const needed = 1 + Math.ceil((count - (canShare ? 2 : 1)) / Math.max(1, depth));
		const total = Math.max(2, Math.min(count, lanes, Math.max(ideal, needed)));
		const share = canShare && count - 1 > 2 * (total - 1) ? 2 : 1;
		const other = count - share;
		return [share, ...Array.from({ length: total - 1 }, (_, i) => Math.ceil((other - i) / (total - 1)))];
	}

	next(): TernPanePlacement {
		const sizes = this.#sizes(this.agents.length + 2);
		if (sizes.length > this.#lanes.length)
			return { block: this.#lanes.at(-1)![0]!, dir: this.#wide ? "right" : "down" };
		const lane = this.#lanes.find((lane, i) => lane.length < sizes[i]!)!;
		return { block: lane.at(-1)!, dir: this.#wide ? "down" : "right" };
	}

	add(placement: TernPanePlacement, block: number, aboveMain = false): TernPaneMove[] {
		if (aboveMain) {
			this.#aboveMain = block;
			return [{ block, target: this.main, dir: "above" }];
		}
		const lane = this.#lanes.find(candidate => candidate.includes(placement.block))!;
		if (placement.dir === (this.#wide ? "down" : "right")) {
			lane.push(block);
			return [];
		}
		this.#lanes.push([block]);
		// A perpendicular split creates a nested leaf. Restore its previous siblings to their lane.
		return lane.slice(1).map((pane, i) => this.#stack(pane, lane[i]!));
	}

	#stack(block: number, target: number): TernPaneMove {
		return { block, target, dir: this.#wide ? "below" : "right-of" };
	}

	remove(block: number): void {
		if (this.#aboveMain === block) this.#aboveMain = undefined;
		const i = this.#lanes.findIndex(lane => lane.includes(block));
		if (i < 0) return;
		const lane = this.#lanes[i]!;
		lane.splice(lane.indexOf(block), 1);
		if (!lane.length) this.#lanes.splice(i, 1);
	}

	reflow(): TernPaneMove[] {
		const moves: TernPaneMove[] = [];
		// Measure along the existing axes until the tree can actually rotate. Tern
		// splits a leaf, so establish the lane heads before stacking their siblings.
		const wide = this.#targetWide;
		if (this.#wide !== wide) {
			this.#wide = wide;
			const blocks = this.#lanes.flat();
			const sizes = this.#sizes(blocks.length);
			this.#lanes.length = 0;
			let offset = 0;
			for (const size of sizes) {
				const lane = blocks.slice(offset, offset + size);
				const previous = this.#lanes.at(-1);
				if (previous) moves.push({ block: lane[0]!, target: previous[0]!, dir: this.#wide ? "right-of" : "below" });
				this.#lanes.push(lane);
				offset += size;
			}
			for (const lane of this.#lanes) {
				for (let i = 1; i < lane.length; i++) moves.push(this.#stack(lane[i]!, lane[i - 1]!));
			}
			if (this.#aboveMain !== undefined) moves.push({ block: this.#aboveMain, target: this.main, dir: "above" });
			return moves;
		}

		// With the same orientation, only move surplus panes.
		const sizes = this.#sizes(this.agents.length + 1);
		for (let i = 0; i < sizes.length; i++) {
			while ((this.#lanes[i]?.length ?? 0) < sizes[i]!) {
				const source = this.#lanes.find((lane, index) => lane.length > (sizes[index] ?? 0))!;
				const block = source.pop()!;
				const target = this.#lanes[i];
				if (target) {
					moves.push(this.#stack(block, target.at(-1)!));
					target.push(block);
				} else {
					const anchor = this.#lanes.at(-1)![0]!;
					const dir = this.#wide ? "right" : "down";
					moves.push({ block, target: anchor, dir: this.#wide ? "right-of" : "below" });
					moves.push(...this.add({ block: anchor, dir }, block));
				}
			}
		}
		this.#lanes.length = sizes.length;
		return moves;
	}
}
