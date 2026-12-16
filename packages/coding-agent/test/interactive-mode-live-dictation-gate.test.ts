import { describe, expect, it, vi } from "bun:test";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/live-command-controller";
import { STTController } from "@oh-my-pi/pi-coding-agent/stt";
import { cfgSttEnabled } from "@oh-my-pi/pi-coding-agent/stt/settings";
import { InputController } from "../src/modes/controllers/input-controller";
import type { SubmittedUserInput } from "../src/modes/types";
import * as microphone from "../src/utils/microphone";
import { nativeShell } from "./helpers/native-shell";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode live mode vs. composer dictation", () => {
	const h = useModeHarness({ setup: () => cfgSttEnabled.override(settings, true) });

	it("sends only the kept recordings with the draft, even if a cancelled microphone delivers late samples", async () => {
		const model = h.modelRegistry.find("openai-codex", "gpt-6.3-astra")!;
		await h.session.setModelTemporary(model);
		const callbacks: microphone.MicrophoneAudio[] = [];
		const stop = vi.fn();
		vi.spyOn(microphone, "openMicrophone").mockImplementation(async audio => {
			callbacks.push(audio);
			return { stop };
		});
		await using ui = await nativeShell(h.mode.shell);
		const { composer } = h.mode;
		composer.setDisableSubmit(false);
		new InputController(h.mode).setupEditorSubmitHandler();
		const submitted = Promise.withResolvers<SubmittedUserInput>();
		h.mode.onInputCallback = vi.fn(submitted.resolve);
		composer.insertText("Compare these");
		composer.attachImage({
			type: "image",
			mimeType: "image/png",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
		});
		ui.click("button", "voice");
		await Promise.resolve();
		callbacks[0]!(null, Float32Array.of(1));
		ui.click("button", "cancel");
		ui.click("button", "voice");
		await Promise.resolve();
		callbacks[0]!(null, Float32Array.of(-1));
		callbacks[1]!(null, Float32Array.of(0.5, -0.5));
		ui.click("button", "attach");
		expect(h.mode.onInputCallback).not.toHaveBeenCalled();
		ui.click("button", "voice");
		await Promise.resolve();
		callbacks[2]!(null, Float32Array.of(0.25));
		ui.click("button", "send");
		expect(stop).toHaveBeenCalledTimes(3);
		const input = await submitted.promise;
		expect(input.text).toContain("Compare these");
		expect(input.images?.map(image => image.mimeType)).toEqual(["image/png"]);
		expect(
			input.audios?.map(audio => {
				const wav = Buffer.from(audio.data, "base64");
				expect(audio.mimeType).toBe("audio/wav");
				expect(wav.readUInt32LE(24)).toBe(16_000);
				return [...wav.subarray(44)];
			}),
		).toEqual([
			[0xff, 0x3f, 0, 0xc0],
			[0xff, 0x1f],
		]);
	});

	it("refuses live mode while a microphone click is still loading the recognizer", async () => {
		const pendingStart = Promise.withResolvers<void>();
		// The controller stays `idle` until the recognizer finishes loading.
		vi.spyOn(STTController.prototype, "start").mockReturnValue(pendingStart.promise);
		const liveCommand = vi.spyOn(LiveCommandController.prototype, "handleCommand").mockResolvedValue(undefined);
		const showWarning = vi.spyOn(h.mode, "showWarning").mockImplementation(() => {});

		await h.mode.handleLiveCommand();
		expect(liveCommand).toHaveBeenCalledTimes(1);

		await using ui = await nativeShell(h.mode.shell);
		ui.click("button", "dictation");
		await h.mode.handleLiveCommand();

		expect(liveCommand).toHaveBeenCalledTimes(1);
		expect(showWarning).toHaveBeenCalledWith("Finish the current speech-to-text capture before starting live mode.");
		pendingStart.resolve();
	});
});
