import { ValidationError } from "../../error";
import type { AssistantMessage, AudioContent, DeveloperMessage, ToolResultMessage, UserMessage } from "../../types";
import type { ResponseInputContent } from "../openai-responses-wire";

// Responses counts decoded mono PCM16 at 24 kHz, independently of the token window.
const MAX_BYTES = 64 * 1024 * 1024;
const RATE = 24_000;
export const AUDIO_LIMIT_MESSAGE =
	"Combined audio exceeds the 64 MiB decoded input limit (audio_too_large). Split the recordings across separate requests.";

/** Decoded 24 kHz mono PCM16 budget, or unknown for an unprobed recording. */
export function estimateDecodedAudioBytes(audio: AudioContent): number | undefined {
	if (audio.format?.type === "audio/pcm") {
		const samples = Buffer.byteLength(audio.data, "base64") / 2;
		return 2 * Math.ceil((samples * RATE) / (audio.format.sampleRate ?? 16_000));
	}
	return audio.durationSeconds === undefined ? undefined : 2 * Math.ceil(audio.durationSeconds * RATE);
}

/** Persistent occurrence identity shared by Codex replay and manual audio removal. */
export function codexAudioKey(message: UserMessage | DeveloperMessage | ToolResultMessage, ordinal: number): string {
	const owner = message.role === "toolResult" ? message.toolCallId : message.role;
	return `${message.timestamp}:${owner}:${ordinal}`;
}

interface Recording {
	key: string;
	content: ResponseInputContent[];
	index: number;
	audio: AudioContent;
	tool: boolean;
}

/** Tracks only audio actually encoded into request-owned content arrays, including hoisted tool media. */
export class CodexAudioBudget {
	#recordings: Recording[] = [];
	#heard = 0;
	#completed = 0;
	#previous = new Set<string>();
	#history: Recording[] = [];
	#retries = 0;
	readonly omitted: string[] = [];

	add(message: UserMessage | DeveloperMessage | ToolResultMessage, content: ResponseInputContent[], start = 0): void {
		if (typeof message.content === "string") return;
		let source = 0;
		let ordinal = 0;
		for (let index = start; index < content.length; index++) {
			if (content[index]?.type !== "input_audio") continue;
			while (source < message.content.length) {
				const audio = message.content[source++];
				if (audio?.type !== "audio") continue;
				const key = codexAudioKey(message, ordinal++);
				this.#recordings.push({ key, content, index, audio, tool: message.role === "toolResult" });
				break;
			}
		}
	}

	/** A full native history snapshot replaces the preceding input, including its audio slots. */
	replaceHistory(): void {
		this.#recordings.length = 0;
		this.#heard = 0;
		this.#completed = 0;
		this.#previous.clear();
	}

	assistant(message: AssistantMessage): void {
		if (message.stopReason === "error" || message.stopReason === "aborted") return;
		this.#heard = this.#recordings.length;
		if (message.stopReason !== "toolUse") this.#completed = this.#heard;
		for (const key of message.codexAudioOmissions ?? []) this.#previous.add(key);
	}

	#omit(recording: Recording): void {
		const { content, index, audio, key } = recording;
		const source = audio.sourcePath && !recording.tool ? `: ${audio.sourcePath}` : "";
		content[index] = { type: "input_text", text: `[Earlier audio omitted for size${source}]` };
		if (!this.#previous.has(key)) this.omitted.push(key);
	}

	apply(): void {
		let remaining = MAX_BYTES;
		// A tool call consumes preceding tool results, but the user's uploads stay pinned until turn end.
		for (const [i, recording] of this.#recordings.entries()) {
			if (i >= (recording.tool ? this.#heard : this.#completed))
				remaining -= estimateDecodedAudioBytes(recording.audio) ?? 0;
			else if (this.#previous.has(recording.key)) this.#omit(recording);
			else this.#history.push(recording);
		}
		if (remaining < 0) throw new ValidationError(AUDIO_LIMIT_MESSAGE);
		this.#history.reverse();
		for (const recording of this.#history) {
			const size = estimateDecodedAudioBytes(recording.audio) ?? 0;
			if (size <= remaining) remaining -= size;
			else this.#omit(recording);
		}
	}

	/** As in Codex, try oldest first. On the third and final retry isolate the required audio. */
	trimForRetry(): boolean {
		this.#retries++;
		const before = this.omitted.length;
		while (this.#history.length) {
			const recording = this.#history.pop()!;
			if (recording.content[recording.index]?.type !== "input_audio") continue;
			this.#omit(recording);
			if (this.#retries < 3) break;
		}
		return this.omitted.length > before;
	}
}
