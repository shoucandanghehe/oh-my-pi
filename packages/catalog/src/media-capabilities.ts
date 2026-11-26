import type { Effort } from "./effort";
import { resolveWireModelId } from "./model-thinking";
import type { Api, InputModality, KnownApi, Model, ResolvedModelRoute, SupportedMediaForm } from "./types";

export interface MediaTransportPolicy {
	readonly user: readonly SupportedMediaForm[];
	readonly toolResult: readonly SupportedMediaForm[];
}

const NONE: readonly SupportedMediaForm[] = Object.freeze([]);
const WAV: SupportedMediaForm = Object.freeze({
	modality: "audio",
	mimeTypes: Object.freeze(["audio/wav", "audio/x-wav", "audio/wave"]),
	wireShape: "input_audio",
	normalizedFormat: "wav",
});
const MP3: SupportedMediaForm = Object.freeze({
	modality: "audio",
	mimeTypes: Object.freeze(["audio/mpeg", "audio/mp3"]),
	wireShape: "input_audio",
	normalizedFormat: "mp3",
});
const OPENAI_AUDIO = Object.freeze([WAV, MP3]);
// Responses uses data URLs (and an optional PCM sample rate), not Chat's
// input_audio.{data,format}. Tool audio is hoisted to a user message.
const RESPONSES_AUDIO: SupportedMediaForm = Object.freeze({
	modality: "audio",
	mimeTypes: Object.freeze([...WAV.mimeTypes, ...MP3.mimeTypes, "audio/mp4", "audio/webm", "audio/ogg", "audio/pcm"]),
	wireShape: "audio_url",
});
const RESPONSES_MEDIA = Object.freeze([RESPONSES_AUDIO]);
const OPENAI_VIDEO: SupportedMediaForm = Object.freeze({
	modality: "video",
	mimeTypes: Object.freeze([
		"video/mp4",
		"video/webm",
		"video/quicktime",
		"video/x-msvideo",
		"video/x-ms-wmv",
		"video/x-m4v",
		"video/x-matroska",
	]),
	wireShape: "video_url",
});
const OPENAI_MEDIA = Object.freeze([...OPENAI_AUDIO, OPENAI_VIDEO]);
const GOOGLE_AUDIO: SupportedMediaForm = Object.freeze({
	modality: "audio",
	mimeTypes: Object.freeze([
		"audio/wav",
		"audio/mp3",
		"audio/mpeg",
		"audio/aiff",
		"audio/aac",
		"audio/ogg",
		"audio/flac",
		"audio/mp4",
		"audio/m4a",
		"audio/webm",
	]),
	wireShape: "inlineData",
});
const GOOGLE_VIDEO: SupportedMediaForm = Object.freeze({
	modality: "video",
	mimeTypes: Object.freeze([
		"video/mp4",
		"video/mpeg",
		"video/mov",
		"video/avi",
		"video/x-flv",
		"video/mpg",
		"video/webm",
		"video/wmv",
		"video/3gpp",
	]),
	wireShape: "inlineData",
});
const GOOGLE_MEDIA = Object.freeze([GOOGLE_AUDIO, GOOGLE_VIDEO]);
const INTERACTION_MEDIA = Object.freeze(
	GOOGLE_MEDIA.map(form => Object.freeze({ ...form, wireShape: "interactionClip" })),
);
const unsupported = (): MediaTransportPolicy => ({ user: NONE, toolResult: NONE });

/**
 * Exhaustive transport truth for the built-in APIs. Vendor
 * metadata is deliberately absent from this table: an encoder exists or it
 * does not. Client video references use supportsVideoRead independently
 * of native inline video. Bedrock video remains off until a primary-source
 * exact Nova route allowlist is available on this branch.
 */
export const BUILTIN_MEDIA_POLICIES: Readonly<Record<KnownApi, MediaTransportPolicy>> = Object.freeze({
	"openai-completions": { user: OPENAI_MEDIA, toolResult: OPENAI_MEDIA },
	"openai-responses": { user: RESPONSES_MEDIA, toolResult: RESPONSES_MEDIA },
	openrouter: unsupported(),
	"openai-codex-responses": { user: RESPONSES_MEDIA, toolResult: RESPONSES_MEDIA },
	"azure-openai-responses": { user: RESPONSES_MEDIA, toolResult: RESPONSES_MEDIA },
	"anthropic-messages": unsupported(),
	"apple-foundation-models": unsupported(),
	"bedrock-converse-stream": unsupported(),
	"google-generative-ai": { user: GOOGLE_MEDIA, toolResult: GOOGLE_MEDIA },
	"google-interactions": { user: INTERACTION_MEDIA, toolResult: INTERACTION_MEDIA },
	"antigravity-acp": unsupported(),
	"google-vertex": { user: GOOGLE_MEDIA, toolResult: GOOGLE_MEDIA },
	"ollama-chat": unsupported(),
	"cursor-agent": unsupported(),
	"gitlab-duo-agent": unsupported(),
	"devin-agent": unsupported(),
	"kiro-api": unsupported(),
});

function policyFor(api: Api): MediaTransportPolicy {
	return Object.hasOwn(BUILTIN_MEDIA_POLICIES, api)
		? BUILTIN_MEDIA_POLICIES[api as KnownApi]
		: { user: NONE, toolResult: NONE };
}

function effectiveInput(vendorInput: readonly InputModality[], forms: readonly SupportedMediaForm[]): InputModality[] {
	const effective: InputModality[] = [];
	if (vendorInput.includes("text")) effective.push("text");
	if (vendorInput.includes("image")) effective.push("image");
	if (vendorInput.includes("audio") && forms.some(form => form.modality === "audio")) effective.push("audio");
	if (vendorInput.includes("video") && forms.some(form => form.modality === "video")) effective.push("video");
	return effective;
}

export function resolveEffectiveMediaCapabilities(
	api: Api,
	vendorInput: readonly InputModality[],
	toolResultInput: readonly InputModality[] = vendorInput,
): Pick<ResolvedModelRoute, "input" | "toolResultInput" | "userMediaForms" | "toolResultMediaForms"> {
	const policy = policyFor(api);
	return {
		input: effectiveInput(vendorInput, policy.user),
		toolResultInput: effectiveInput(toolResultInput, policy.toolResult),
		userMediaForms: policy.user,
		toolResultMediaForms: policy.toolResult,
	};
}

export function resolveModelRoute<TApi extends Api>(
	model: Model<TApi>,
	effort?: Effort,
	explicitWireModelId?: string,
): ResolvedModelRoute {
	const wireModelId = explicitWireModelId ?? resolveWireModelId(model, effort);
	const defaultVendorInput = model.vendorInput ?? model.input ?? ["text"];
	// A routed id without its own evidence inherits the default capabilities.
	const memberInput = model.vendorInputByWireModel?.[wireModelId];
	const vendorInput = memberInput ?? defaultVendorInput;
	const input = memberInput ?? model.input ?? defaultVendorInput;
	// Hoisted clips need both positions. A sibling can add media absent from
	// the default route, but cannot undo an explicit tool-only restriction.
	const toolLimit = model.toolResultInput;
	const restricted = toolLimit && (!model.vendorInput || model.input.some(modality => !toolLimit.includes(modality)));
	const toolInput = (memberInput ?? toolLimit ?? input).filter(modality => {
		if (modality !== "audio" && modality !== "video") return true;
		return input.includes(modality) && (!restricted || toolLimit?.includes(modality));
	});
	return {
		wireModelId,
		vendorInput,
		...resolveEffectiveMediaCapabilities(model.api, input, toolInput),
	};
}

export function withResolvedModelRoute<TApi extends Api>(model: Model<TApi>, route: ResolvedModelRoute): Model<TApi> {
	const resolved = Object.create(Object.getPrototypeOf(model)) as Model<TApi>;
	return Object.assign(resolved, model, {
		requestModelId: route.wireModelId,
		vendorInput: [...route.vendorInput],
		input: [...route.input],
		toolResultInput: [...route.toolResultInput],
	});
}

export function findSupportedMediaForm(
	forms: readonly SupportedMediaForm[],
	modality: "audio" | "video",
	mimeType: string,
): SupportedMediaForm | undefined {
	const normalizedMime = mimeType.toLowerCase();
	return forms.find(form => form.modality === modality && form.mimeTypes.includes(normalizedMime));
}
