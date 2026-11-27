/** Skill invocations (`card` `omp.skill`): a callout box or an inline chip in the user bubble, the skill prompt when expanded. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { type TextRow, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { RichTextTermChip } from "../../../atoms";
import { fillRow, termOf } from "./fill";
import { fileLink } from "../tools/file-common";
import { bubbleMarkdown, glowKeywords } from "./user";
import type { GlowingKeyword } from "../../composer/magic-keywords";

interface SkillTerm {
	label: string;
	/** The skill's SKILL.md: the pill links to it. */
	path?: string;
	lines?: string;
	leading: boolean;
	draft: string;
	chips: readonly RichTextTermChip[];
	prompt: string;
	promptChips?: readonly RichTextTermChip[];
	expanded: boolean;
	/** Magic keywords that glow in the draft. */
	keywords?: readonly GlowingKeyword[];
}

const BG = "userMessageBg";

function paintSkill(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const term = termOf<SkillTerm>(node);
	const width = cx.width;
	const boxWidth = Math.max(1, width - 1);
	const inner = Math.max(1, boxWidth - 2);
	const pill = fileLink(
		cx,
		theme.bg("customMessageBg", theme.fg("customMessageLabel", `\x1b[1m${term.label ?? ""}\x1b[22m`)),
		term.path,
		1,
	);
	const header = term.lines ? `${pill}  ${theme.fg("muted", term.lines)}` : pill;
	const content: string[] = [...wrap(header, inner)];
	const paintProse = term.draft ? glowKeywords(cx, term.draft, term.keywords ?? [], term.chips ?? []) : undefined;
	const textRows: (TextRow | undefined)[] = [];
	const rail = theme.bg(BG, theme.fg("customMessageLabel", theme.symbols.symbol("skill.rail")));
	const inset = visibleWidth(rail) + 1;
	const append = ({ rows, textRows: source }: Block): void => {
		const top = content.length + 1;
		source?.forEach((row, i) => {
			if (row) textRows[top + i] = { ...row, start: row.start + inset, end: row.end + inset };
		});
		content.push(...rows);
	};
	if (term.leading && term.draft) {
		content.push("");
		append(bubbleMarkdown(theme, term.draft, inner, { chips: term.chips, paintProse, hyperlinks: cx.hyperlinks }));
	}
	if (term.expanded && term.prompt) {
		content.push("", theme.fg("muted", "prompt"), "");
		append(bubbleMarkdown(theme, term.prompt, inner, { chips: term.promptChips, hyperlinks: cx.hyperlinks }));
	}
	const callout = ["", ...content, ""].map(row => rail + fillRow(theme, BG, row === "" ? "" : ` ${row}`, boxWidth));
	if (term.leading) return { rows: callout, textRows };
	const bubble = term.draft
		? bubbleMarkdown(theme, term.draft, width, {
				chips: term.chips,
				paintProse,
				padding: 1,
				hyperlinks: cx.hyperlinks,
			})
		: undefined;
	const rows = bubble?.rows.map(row => fillRow(theme, BG, row, width)) ?? [];
	if (!term.expanded) return { rows, textRows: bubble?.textRows };
	const descriptions = bubble?.textRows?.slice() ?? [];
	descriptions.length = rows.length;
	return { rows: [...rows, ...callout], textRows: [...descriptions, ...textRows] };
}

defineRolePainter("card", "omp.skill", paintSkill);
