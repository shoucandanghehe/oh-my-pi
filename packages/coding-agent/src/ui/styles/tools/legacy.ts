/** `legacy`: rows drawn by a tool's render hooks (`term.parts`), followed by its result media markers. */
import { isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { offsetBlock, stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import { paintRows } from "../../extensions/render-output";
import type { LegacyTerm, ToolRenderPart } from "../../tools/legacy";
import { tint, tintRow } from "./default";
import { defineToolLook, resultMediaRows, toolProps } from "./look";

/** Stack hook output without losing interactive nodes' hit regions. */
export function paintLegacyParts(cx: PaintContext, parts: readonly ToolRenderPart[], width: number): Block {
	return stack(
		parts.map(part => (isUiNode(part) ? cx.paint(part, width) : { rows: paintRows(part, width) })),
		0,
	);
}

function paintLegacy(node: UiNode, cx: PaintContext): Block {
	const term = toolProps(node).term as Partial<LegacyTerm> | undefined;
	const width = cx.width;
	const inner = term?.boxed ? Math.max(1, width - 2) : width;
	const parts = paintLegacyParts(cx, term?.parts ?? [], inner);
	const media = resultMediaRows(node, cx, inner);
	const block = media.length ? stack([parts, { rows: media }], 0) : parts;
	if (!term?.boxed || block.rows.length === 0) return block;
	const key = tint(toolProps(node));
	const rows = ["", ...block.rows.map(line => ` ${line}`), ""].map(row => tintRow(cx.theme, key, row, width));
	return { rows, ...offsetBlock(block, 1, 1) };
}

defineToolLook("legacy", { paint: paintLegacy });
