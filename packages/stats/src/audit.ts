import type { StopReason, Usage } from "@oh-my-pi/pi-ai";
import { quantile } from "./spotlight-bootstrap";

/** In-place reduction for the local audit. Empty populations have no quantiles. */
function distribution(values: number[]) {
	values.sort((a, b) => a - b);
	return {
		n: values.length,
		p50: values.length ? quantile(values, 0.5) : null,
		p90: values.length ? quantile(values, 0.9) : null,
		p95: values.length ? quantile(values, 0.95) : null,
	};
}

/** What the journal charged, including attempts that didn't finish normally. */
export class AuditUsage {
	requests = 0;
	errors = 0;
	aborted = 0;
	unpriced = 0;
	cost = 0;
	input = 0;
	cacheRead = 0;
	cacheWrite = 0;
	output = 0;
	peakContext = 0;
	#ttft: number[] = [];
	#duration: number[] = [];

	add(request: { usage: Usage; stopReason: StopReason; ttft?: number; duration?: number }): void {
		const { usage, stopReason, ttft, duration } = request;
		this.requests++;
		if (stopReason === "error") this.errors++;
		if (stopReason === "aborted") this.aborted++;
		if (typeof usage?.cost?.total === "number") this.cost += usage.cost.total;
		else this.unpriced++;
		this.input += usage?.input ?? 0;
		this.cacheRead += usage?.cacheRead ?? 0;
		this.cacheWrite += usage?.cacheWrite ?? 0;
		this.output += usage?.output ?? 0;
		this.peakContext = Math.max(this.peakContext, promptTokens(usage));
		if (typeof ttft === "number") this.#ttft.push(ttft);
		if (typeof duration === "number") this.#duration.push(duration);
	}

	summary() {
		const prompt = this.input + this.cacheRead + this.cacheWrite;
		return {
			...this,
			cacheRate: prompt ? this.cacheRead / prompt : null,
			ttftMs: distribution(this.#ttft),
			durationMs: distribution(this.#duration),
		};
	}
}

export function promptTokens(usage: Usage): number {
	return (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
}

/** One user turn's observed traffic. Keep the small per-turn samples for pooling across machines. */
export interface AuditTurn {
	version: string;
	model: string;
	effort: string;
	requests: number;
	batches: number;
	calls: number;
	mainCost: number;
	backgroundCost: number;
	unpriced: number;
	compactions: number;
}

export function summarizeTurns(turns: AuditTurn[]) {
	const ranked = turns.filter(turn => turn.batches > 0).sort((a, b) => b.batches - a.batches);
	const top = ranked.slice(0, Math.ceil(ranked.length / 10));
	const totalBatches = ranked.reduce((sum, turn) => sum + turn.batches, 0);
	function population(rows: AuditTurn[]) {
		return {
			count: rows.length,
			requests: distribution(rows.map(turn => turn.requests)),
			cost: distribution(rows.filter(turn => !turn.unpriced).map(turn => turn.mainCost + turn.backgroundCost)),
		};
	}
	return {
		...population(turns),
		withTools: ranked.length,
		batchesWithTools: distribution(ranked.map(turn => turn.batches)),
		byWorkload: {
			noTools: population(turns.filter(turn => !turn.batches)),
			oneToNineBatches: population(ranked.filter(turn => turn.batches < 10)),
			tenPlusBatches: population(ranked.filter(turn => turn.batches >= 10)),
		},
		topDecile: {
			count: top.length,
			batchShare: totalBatches ? top.reduce((sum, turn) => sum + turn.batches, 0) / totalBatches : null,
		},
		samples: turns,
	};
}

export interface AuditBatch {
	reads: number;
	revisits: number;
	readTokens: number;
	cost: number;
}

/** Compare equal windows of tool decisions within a turn, never across another compaction. */
export class CompactionWindows {
	count = 0;
	paired = 0;
	readonly batchesPerSide = 10;
	before: AuditBatch = { reads: 0, revisits: 0, readTokens: 0, cost: 0 };
	after: AuditBatch = { reads: 0, revisits: 0, readTokens: 0, cost: 0 };
	#leadingReadBatches: number[] = [];

	compare(batches: AuditBatch[], cuts: number[]): void {
		const width = this.batchesPerSide;
		for (const [i, at] of cuts.entries()) {
			if (at - (cuts[i - 1] ?? 0) < width || (cuts[i + 1] ?? batches.length) - at < width) continue;
			this.paired++;
			let leading = 0;
			for (let j = at - width; j < at + width; j++) {
				const batch = batches[j];
				const side = j < at ? this.before : this.after;
				side.reads += batch.reads;
				side.revisits += batch.revisits;
				side.readTokens += batch.readTokens;
				side.cost += batch.cost;
				if (j === at + leading && batch.reads > 0) leading++;
			}
			this.#leadingReadBatches.push(leading);
		}
	}

	summary() {
		return { ...this, leadingReadBatches: distribution(this.#leadingReadBatches) };
	}
}
