import { $env } from "@oh-my-pi/pi-utils";
import { ValidationError } from "../error/validation";
import type { Api, AudioContent, ImageContent, Model, TextContent, UserContentBlock, VideoContent } from "../types";

export const NON_VISION_IMAGE_PLACEHOLDER = "[image omitted: model does not support vision]";
export const NON_AUDIO_PLACEHOLDER = "[audio omitted: model does not support audio]";
export const NON_VIDEO_PLACEHOLDER = "[video omitted: model does not support video]";

/** Chat/Gemini accept inline bytes, never the client-side video_read handle. */
export function inlineMediaBlock(
	block: UserContentBlock,
	supportsAudio: boolean,
): TextContent | ImageContent | AudioContent | VideoContent {
	if (block.type === "video" && "videoId" in block) {
		return block.preview ?? { type: "text", text: NON_VIDEO_PLACEHOLDER };
	}
	if (block.type === "audio" && block.sourcePath && !supportsAudio) {
		return { type: "text", text: NON_AUDIO_PLACEHOLDER };
	}
	return block;
}

/**
 * Flatten `audio` and `video` blocks for providers that only speak text + images:
 * source-backed audio and video references have fallbacks; inline bytes must
 * not silently disappear even when invoked outside the stream preflight.
 */
export function flattenFallbackMediaBlocks(
	content: ReadonlyArray<UserContentBlock>,
	unsupported?: (type: "audio" | "video") => string,
): ReadonlyArray<TextContent | ImageContent> {
	if (!content.some(block => block.type === "audio" || block.type === "video")) {
		return content as ReadonlyArray<TextContent | ImageContent>;
	}
	const out: Array<TextContent | ImageContent> = [];
	for (const block of content) {
		const part = inlineMediaBlock(block, false);
		if (part.type === "audio" || part.type === "video") {
			throw new ValidationError(unsupported?.(part.type) ?? `Model does not support ${part.type} input`);
		}
		out.push(part);
	}
	return out;
}

export function partitionVisionContent(
	content: ReadonlyArray<UserContentBlock>,
	supportsImages: boolean,
): {
	textBlocks: TextContent[];
	imageBlocks: ImageContent[];
	omittedImages: boolean;
} {
	const flattened = flattenFallbackMediaBlocks(content);
	const textBlocks = flattened.filter((block): block is TextContent => block.type === "text");
	const imageBlocks = flattened.filter((block): block is ImageContent => block.type === "image");
	return {
		textBlocks,
		imageBlocks: supportsImages ? imageBlocks : [],
		omittedImages: !supportsImages && imageBlocks.length > 0,
	};
}

export function joinTextWithImagePlaceholder(text: string, omittedImages: boolean): string {
	const parts: string[] = [];
	if (text.length > 0) {
		parts.push(text);
	}
	if (omittedImages) {
		parts.push(NON_VISION_IMAGE_PLACEHOLDER);
	}
	return parts.join("\n");
}

/**
 * Evaluates whether an OpenAI-compatible Chat Completions model genuinely
 * supports multimodal image inputs on the wire. Defensive guards override
 * misconfigured provider descriptors or user model entries (e.g. text-only
 * DashScope Qwen SKUs, DeepSeek models) whose endpoints reject `image_url`.
 */
export function isOpenAICompletionsVisionSupported(
	model: Model<"openai-completions" | "openrouter">,
	input = model.input,
): boolean {
	return input.includes("image") && !model.compat.stripImageInput;
}

/**
 * Whether the transport that will carry `model` sends image content on the wire.
 *
 * The `pi-native` transport forwards the original context (images included) to
 * the gateway, which resolves its own model server-side, so the Chat
 * Completions guard below never runs client-side and the declared input
 * applies. Otherwise the OpenAI Chat Completions path applies the text-only
 * guard, as does the OpenRouter chat fallback (`PI_OPENROUTER_RESPONSES=0`,
 * which dispatches `openrouter` models through `streamOpenAICompletions`);
 * every other API ships the modalities the model declares. Callers that report
 * or gate on the wire (for example the `omp models` table) read this
 * predicate; declared capability reads `model.input`.
 */
export function sendsImageInputOnWire(model: Model<Api>, input = model.input): boolean {
	if (model.transport !== "pi-native" && isGuardedCompletionsTransport(model)) {
		return isOpenAICompletionsVisionSupported(model, input);
	}
	return input.includes("image");
}

/** True for the transports that encode through the Chat Completions guard. */
function isGuardedCompletionsTransport(model: Model<Api>): model is Model<"openai-completions" | "openrouter"> {
	if (model.api === "openai-completions") return true;
	return model.api === "openrouter" && $env.PI_OPENROUTER_RESPONSES === "0";
}
