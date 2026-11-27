/**
 * History-collapse summaries (`omp.compaction`, `omp.handoff`, `omp.branch`) and a subagent's shared context
 * (`omp.task.context`): a centered ruled label, the detail when expanded.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { renderMarkdownFrame } from "@oh-my-pi/pi-tui/text/markdown/index";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { SummaryTerm } from "../../transcript/messages/summaries";
import { expandKeyLabel } from "../../keys/hints";
import { fillRow, propsOf, termOf } from "./fill";

function dividerRow(cx: PaintContext, term: Partial<SummaryTerm>, expandable: boolean): string {
	const theme = cx.theme;
	const glyph = term.glyph ? theme.symbols.icon(term.glyph) : "";
	let label = glyph ? `${glyph} ${term.label ?? ""}` : (term.label ?? "");
	if (term.warning) label += ` ${theme.fg("warning", theme.symbols.icon("status.warning"))}`;
	const hint = expandable ? ` ${theme.symbols.symbol("sep.dot").trim()} ${expandKeyLabel(theme)}` : "";
	const remaining = cx.width - visibleWidth(label + hint) - 2;
	if (remaining < 4) return theme.fg("muted", label);
	const left = Math.floor(remaining / 2);
	const rule = theme.symbols.box.horizontal;
	return `${theme.fg("dim", rule.repeat(left))} ${theme.fg("muted", label)}${theme.fg("dim", hint)} ${theme.fg("dim", rule.repeat(remaining - left))}`;
}

/** `markdown` in a `customMessageBg` box with one row and one cell of padding. */
function detailBox(cx: PaintContext, markdown: string, marks?: readonly TspSpan[]): Block {
	const theme = cx.theme;
	const { rows, textRows } = renderMarkdownFrame(markdown, Math.max(1, cx.width - 2), {
		theme,
		textStyle: "customMessageText",
		marks,
		hyperlinks: cx.hyperlinks,
	});
	return {
		rows: ["", ...rows.map(row => ` ${row}`), ""].map(row => fillRow(theme, "customMessageBg", row, cx.width)),
		textRows: textRows && [
			undefined,
			...textRows.map(row => row && { ...row, start: row.start + 1, end: row.end + 1 }),
		],
	};
}

function paintSummary(node: UiNode, cx: PaintContext): Block {
	const term = termOf<SummaryTerm>(node);
	const { collapsible, collapsed } = propsOf<{ collapsible?: boolean; collapsed?: boolean }>(node);
	const rows = ["", dividerRow(cx, term, !!collapsible), ""];
	if (!collapsible || collapsed !== false) return { rows };
	const detail = detailBox(cx, term.detail ?? "", term.marks);
	return {
		rows: [...rows, ...detail.rows],
		textRows: detail.textRows && [undefined, undefined, undefined, ...detail.textRows],
	};
}

for (const role of ["omp.compaction", "omp.handoff", "omp.branch", "omp.task.context"]) {
	defineRolePainter("section", role, paintSummary);
}
