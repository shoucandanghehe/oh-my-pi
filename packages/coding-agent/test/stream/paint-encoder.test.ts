import { describe, expect, it } from "bun:test";
import { StreamPaintEncoder } from "@oh-my-pi/pi-coding-agent/stream/paint-encoder";
import { StreamRedactor } from "@oh-my-pi/pi-coding-agent/stream/redactor";

const SIZE = { columns: 40, rows: 2 };

function paint(viewport: string[], history: string[] = []) {
	return { history, viewport, reset: false, alt: false, cursor: null, columns: SIZE.columns, rows: SIZE.rows };
}

describe("StreamPaintEncoder in fullscreen", () => {
	it("patches stable fullscreen rows and sends snapshots for mode changes and large updates", () => {
		const size = { columns: 40, rows: 6 };
		const encoder = new StreamPaintEncoder(size, new StreamRedactor([/secret/g], []));
		const rows = ["one", "two", "three", "four", "five", "six"];
		const push = (viewport: string[], alt: boolean) => encoder.push({ ...paint(viewport), ...size, alt });

		push(rows, false);
		expect(encoder.drain()).toEqual([{ t: "viewport", rows }]);
		push(rows, true);
		expect(encoder.drain()).toEqual([{ t: "viewport", rows }]);

		const changed = ["one", "\x1b[2Jsecret", "three", "four", "five", "six"];
		push(changed, true);
		expect(encoder.drain()).toEqual([{ t: "patch", ops: [[1, "••••••"]], rows: 6 }]);
		push(changed, true);
		expect(encoder.drain()).toEqual([]);

		const updated = ["ONE", "TWO", "THREE", "FOUR", "five", "six"];
		push(updated, true);
		expect(encoder.drain()).toEqual([{ t: "viewport", rows: updated }]);
		push(updated, false);
		expect(encoder.drain()).toEqual([{ t: "viewport", rows: updated }]);

		push(updated, true);
		push(updated, false);
		expect(encoder.drain()).toEqual([{ t: "viewport", rows: updated }]);
	});

	it("resumes with a fullscreen snapshot after a reset, resize or backpressure", () => {
		const encoder = new StreamPaintEncoder(SIZE, new StreamRedactor([], []));
		const initial = { ...paint(["one", "two"]), alt: true };
		encoder.push(initial);
		expect(encoder.drain()).toEqual([{ t: "viewport", rows: ["one", "two"] }]);

		encoder.push({ ...initial, reset: true, history: ["replayed"] });
		expect(encoder.drain()).toEqual([
			{ t: "reset" },
			{ t: "history", rows: ["replayed"] },
			{ t: "viewport", rows: ["one", "two"] },
		]);

		const resized = { ...initial, columns: 60 };
		encoder.push(resized);
		expect(encoder.drain()).toEqual([
			{ t: "resize", cols: 60, rows: 2 },
			{ t: "viewport", rows: ["one", "two"] },
		]);

		encoder.push({ ...resized, viewport: ["one", "TWO"] });
		expect(encoder.drain({ screen: false })).toEqual([]);
		expect(encoder.drain()).toEqual([{ t: "viewport", rows: ["one", "TWO"] }]);
	});
});

describe("StreamPaintEncoder while the consumer is backpressured", () => {
	it("holds the viewport, then resends it redacted with the redactor current at resync", () => {
		const encoder = new StreamPaintEncoder(SIZE, new StreamRedactor([/alpha/g], []));
		encoder.push(paint(["prompt", "alpha beta"], ["old alpha line"]));

		// Backpressured: control frames and history only, redacted when drained.
		const held = encoder.drain({ screen: false });
		expect(held).toEqual([{ t: "history", rows: ["old •••••• line"] }]);
		expect(encoder.pending).toBe(true);

		// The secret set grows before the consumer catches up.
		encoder.setRedactor(new StreamRedactor([/alpha/g, /beta/g], []));
		encoder.resync();
		const resumed = encoder.drain();
		expect(resumed).toEqual([{ t: "viewport", rows: ["prompt", "•••••• ••••••"] }]);
		expect(JSON.stringify(resumed)).not.toContain("beta");
		expect(encoder.pending).toBe(false);
	});

	it("resends the last viewport on resync when nothing new was painted", () => {
		const encoder = new StreamPaintEncoder(SIZE, new StreamRedactor([], []));
		encoder.push(paint(["one", "two"]));
		expect(encoder.drain()).toEqual([{ t: "viewport", rows: ["one", "two"] }]);
		encoder.resync();
		expect(encoder.drain()).toEqual([{ t: "viewport", rows: ["one", "two"] }]);
	});
});
