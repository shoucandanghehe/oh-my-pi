/** @jsxImportSource @oh-my-pi/pi-tui */
import * as path from "node:path";
import { WebRtcAudioReceiver } from "@oh-my-pi/pi-natives";
import { type JSXNode, signal } from "@oh-my-pi/pi-tui";
import { errorMessage, logger, sanitizeText } from "@oh-my-pi/pi-utils";
import { remoteAudioEndpoints } from "../../live/remote-audio";
import { encodePcm16Wav, floatToPcm16, rmsLevel } from "../../stt/wav";
import { vocalizer } from "../../tts/vocalizer";
import { meterValue, voiceEnergy } from "../../ui/apps/live-visualizer";
import type { Composer } from "../../ui/composer";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import {
	AUDIO_WAVEFORM_BINS,
	computeWaveformPeaksFromPcm16,
	MAX_AUDIO_DURATION_SEC,
	prepareAudioContent,
} from "../../utils/audio";
import { type MediaFileSession, persistSessionMediaFile } from "../../utils/media-file";
import { type MicrophoneAudio, openMicrophone } from "../../utils/microphone";

const SAMPLE_RATE = 16_000;
const REMOTE = "voice.remote:";

/** One capture owns the microphone until cancellation, attachment or submission. */
export class VoiceMessage {
	readonly #state = signal<"idle" | "starting" | "recording">("idle");
	readonly #level = signal(0);
	#capture?: AbortController;
	#chunks: Int16Array[] = [];
	#samples = 0;

	constructor(
		readonly composer: Composer,
		readonly session: () => MediaFileSession,
		readonly available: () => boolean,
		readonly warn: (message: string) => void,
	) {}

	get active(): boolean {
		return this.#state() !== "idle";
	}

	control(): JSXNode {
		const state = this.#state();
		if (state === "idle") {
			if (!this.available()) return undefined;
			const { endpoints } = remoteAudioEndpoints.state();
			return endpoints.length ? (
				<menu
					key="voice-devices"
					icon="mic"
					trigger="quiet"
					title="Record a voice message"
					items={[
						{ id: "voice.record", label: "Host microphone" },
						...endpoints.map(endpoint => ({
							id: REMOTE + endpoint.id,
							label: `Remote: ${sanitizeText(endpoint.label)}`,
						})),
					]}
				/>
			) : (
				<button
					key="voice"
					icon="mic"
					variant="quiet"
					title="Record a voice message with the host microphone"
					actions={{ click: "voice.record" }}
				/>
			);
		}
		return (
			<row key="recording" role="omp.composer.recording" align="center" gap="xs">
				{state === "starting" ? (
					<spinner key="starting" style="orbit" label="Opening microphone…" />
				) : (
					[
						<button
							key="attach"
							icon="stop"
							variant="quiet"
							title="Stop and attach to draft"
							actions={{ click: "voice.attach" }}
						/>,
						<meter key="level" style="wave" size="sm" tone="error" value={this.#level} />,
						<elapsed key="time" age={0} format="clock" />,
						<button
							key="send"
							icon="send"
							title="Send recording with draft"
							variant="primary"
							actions={{ click: "voice.send" }}
						/>,
					]
				)}
				<button
					key="cancel"
					icon="x"
					variant="quiet"
					title="Discard recording"
					actions={{ click: "voice.cancel" }}
				/>
			</row>
		);
	}

	handleAction(action: string): boolean {
		if (action === "voice.cancel") this.cancel();
		else if (action === "voice.send" || action === "voice.attach") void this.#finish(action === "voice.send");
		else if (action === "voice.record" || action.startsWith(REMOTE)) {
			if (!this.active && this.available())
				void this.#start(action === "voice.record" ? undefined : action.slice(REMOTE.length));
		} else return false;
		return true;
	}

	async #start(endpoint?: string): Promise<void> {
		this.#capture = new AbortController();
		const { signal } = this.#capture;
		vocalizer.duck();
		this.#state.set("starting");
		const fail = (error: unknown) => {
			if (signal.aborted) return;
			if (this.#samples) void this.#finish(false);
			else this.cancel();
			this.warn(sanitizeText(errorMessage(error)));
		};
		const onAudio: MicrophoneAudio = (error, samples) => {
			if (signal.aborted) return;
			if (error) return fail(error);
			if (!samples.length) return;
			const remaining = MAX_AUDIO_DURATION_SEC * SAMPLE_RATE - this.#samples;
			const chunk = samples.length > remaining ? samples.subarray(0, remaining) : samples;
			this.#chunks.push(floatToPcm16(chunk));
			this.#samples += chunk.length;
			this.#level.set(meterValue(voiceEnergy(rmsLevel(chunk))));
			this.#state.set("recording");
			if (chunk.length === remaining) {
				void this.#finish(false);
				this.warn("Voice message reached the duration limit and was attached to the draft.");
			}
		};
		try {
			if (endpoint === undefined) {
				const mic = await openMicrophone(onAudio, signal);
				if (signal.aborted) mic.stop();
				else signal.addEventListener("abort", () => mic.stop(), { once: true });
				return;
			}
			const call = crypto.randomUUID();
			const receiver = new WebRtcAudioReceiver(onAudio, (error, message) => fail(error ?? message));
			signal.addEventListener(
				"abort",
				() => {
					void receiver
						.close()
						.catch(error => logger.warn("Voice receiver close failed", { error: errorMessage(error) }));
				},
				{ once: true },
			);
			const offer = await remoteAudioEndpoints.offer(
				call,
				endpoint,
				{
					onLevels: () => {}, // The meter follows the samples actually received.
					onEnded: error => fail(error ?? "Remote microphone disconnected"),
				},
				signal,
			);
			const close = () =>
				void remoteAudioEndpoints.close(call).catch(error => this.warn(sanitizeText(errorMessage(error))));
			if (signal.aborted) return close();
			signal.addEventListener("abort", close, { once: true });
			const answer = await receiver.createAnswer(offer);
			if (!signal.aborted) await remoteAudioEndpoints.answer(call, answer);
		} catch (error) {
			fail(error);
		}
	}

	async #finish(send: boolean): Promise<void> {
		if (this.#state.peek() !== "recording") return;
		const samples = this.#samples;
		const duration = samples / SAMPLE_RATE;
		const chunks = this.#chunks;
		this.cancel();
		const wav = encodePcm16Wav(chunks, SAMPLE_RATE);
		const pcm = new Int16Array(wav.buffer, wav.byteLength - samples * Int16Array.BYTES_PER_ELEMENT);
		const waveform = computeWaveformPeaksFromPcm16(pcm, 1, AUDIO_WAVEFORM_BINS);
		const load = this.composer.beginAudioAttachment();
		if (send && this.available()) this.composer.submit();
		const session = this.session();
		let sourcePath: string | undefined;
		try {
			using tmp = TempDir.createSync("@pi-voice-");
			const file = path.join(tmp.path(), "voice.wav");
			await Bun.write(file, wav);
			sourcePath = (await persistSessionMediaFile(file, "audio", session))?.url;
			const { audio } = await prepareAudioContent(file, {
				sourcePath,
				skipWaveform: true,
				meta: {
					durationSec: duration,
					sampleRate: SAMPLE_RATE,
					channels: 1,
					bitrate: SAMPLE_RATE * 16,
					audioCodec: "pcm_s16le",
					formatName: "wav",
				},
			});
			// For very short messages the M4A container may outweigh the recording.
			if (audio.mimeType === "audio/wav" || audio.data.length < 4 * Math.ceil(wav.byteLength / 3)) {
				load.land(audio, duration, sourcePath, waveform);
				return;
			}
		} catch (error) {
			this.warn(sanitizeText(errorMessage(error)));
		}
		load.land(
			{ type: "audio", mimeType: "audio/wav", data: wav.toBase64(), durationSeconds: duration, sourcePath },
			duration,
			sourcePath,
			waveform,
		);
	}

	cancel(): void {
		if (!this.#capture) return;
		this.#capture.abort();
		vocalizer.unduck();
		this.#capture = undefined;
		this.#chunks = [];
		this.#samples = 0;
		this.#state.set("idle");
	}
}
