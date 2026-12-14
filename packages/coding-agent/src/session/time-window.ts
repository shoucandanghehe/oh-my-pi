/**
 * Time windows narrowing reads of local history (sessions, prompts, recaps,
 * transcript records). Bounds are Unix milliseconds: `since` inclusive,
 * `until` exclusive; an omitted bound is open.
 */

import { ToolError } from "../tools/tool-errors";

/** A half-open `[since, until)` span of Unix milliseconds; omitted bounds are open. */
export interface TimeWindow {
	since?: number;
	until?: number;
}

const AGE_UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** Relative ages share one clock; a date without a time means local midnight. */
export function resolveWindow(params: { since?: string; until?: string }, source: string): TimeWindow | undefined {
	if (params.since === undefined && params.until === undefined) return undefined;
	const now = Date.now();
	function instant(value: string, name: "since" | "until"): number {
		const text = value.trim();
		const age = /^(\d+(?:\.\d+)?)\s*([mhdw])$/i.exec(text);
		if (age) return now - Number(age[1]) * AGE_UNIT_MS[age[2].toLowerCase()];
		const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
		if (day) return new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])).getTime();
		const at = Date.parse(text);
		if (Number.isNaN(at)) {
			throw new ToolError(
				`${source} ${name} must be an age like "8d", an ISO date, or an ISO date-time; got "${value}"`,
			);
		}
		return at;
	}
	const since = params.since === undefined ? undefined : instant(params.since, "since");
	const until = params.until === undefined ? undefined : instant(params.until, "until");
	if (since !== undefined && until !== undefined && since >= until) {
		throw new ToolError(`${source} since must be before until`);
	}
	return { since, until };
}

/** Whether the instant `at` falls inside `window`; an absent window holds every instant. */
export function inWindow(at: number, window: TimeWindow | undefined): boolean {
	return (window?.since === undefined || at >= window.since) && (window?.until === undefined || at < window.until);
}

/** `YYYY-MM-DD HH:MM` in local time. */
export function localMinute(at: number): string {
	const time = new Date(at);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())} ${pad(time.getHours())}:${pad(time.getMinutes())}`;
}

/** Whether activity from `first` through `last` overlaps `window`; an absent window overlaps everything. */
export function overlapsWindow(first: number, last: number, window: TimeWindow | undefined): boolean {
	return (
		(window?.since === undefined || last >= window.since) && (window?.until === undefined || first < window.until)
	);
}
