import { describe, expect, it, vi } from "bun:test";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { cfgTuiMaxFps, cfgTuiScreen } from "../src/modes/settings";
import { cfgComputerEnabled } from "../src/tools/settings";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode context figure after an eval-prelude toggle", () => {
	const h = useModeHarness();

	it("uses the fullscreen frame ceiling only when configured, keeping the inline default", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const { frame } = h.term;
		expect(frame.frameInterval.peek()).toBeCloseTo(1000 / 30);
		cfgTuiScreen.override(h.session.settings, "fullscreen");
		cfgTuiMaxFps.override(h.session.settings, 5);
		await Promise.resolve();
		expect(frame.frameInterval.peek()).toBe(200);
		cfgTuiMaxFps.clearOverride(h.session.settings);
		await Promise.resolve();
		expect(frame.frameInterval.peek()).toBe(0);
		cfgTuiScreen.override(h.session.settings, "inline");
		await Promise.resolve();
		expect(frame.frameInterval.peek()).toBeCloseTo(1000 / 30);
	});

	it("shows the prompt's new size once the session rebuilt it, without another event", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const before = h.mode.statusLine.facts().context.tokens;
		// The rebuild the toggle queues changes what the prompt weighs.
		vi.spyOn(h.session, "getContextUsage").mockReturnValue({
			tokens: before + 6000,
			contextWindow: 200000,
			percent: 7,
		});
		expect(h.mode.statusLine.facts().context.tokens).toBe(before);

		cfgComputerEnabled.override(h.session.settings, true);
		// Settled by the status line publishing the figure, not by a delay.
		const shown = Promise.withResolvers<number>();
		const stop = createRoot(dispose => {
			effect(() => {
				const tokens = h.mode.statusLine.facts().context.tokens;
				if (tokens !== before) shown.resolve(tokens);
			});
			return dispose;
		});
		try {
			expect(await shown.promise).toBe(before + 6000);
		} finally {
			stop();
		}
	});
});
