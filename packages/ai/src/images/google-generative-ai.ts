import type { Model } from "@oh-my-pi/pi-catalog/types";
import { withAuth } from "../auth-retry";
import * as AIError from "../error";
import { modelHeaders } from "../utils/media-request";
import {
	errorMessage,
	ImageApiError,
	imageBaseUrl,
	sniffBase64ImageMimeType,
	usageFromWire,
	validateImageInput,
} from "./shared";
import type { GeneratedImage, ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "./types";

interface GeminiPart {
	text?: string;
	thought?: boolean;
	imageMetadata?: { referenceType: "BASE_IMAGE" | "MASK" };
	inlineData?: { data?: string; mimeType?: string };
}

/** One `generateContent` response, or one chunk of its SSE stream. */
export interface GeminiImageResponse {
	candidates?: Array<{
		content?: { parts?: GeminiPart[] };
		finishReason?: string;
		groundingMetadata?: {
			groundingChunks?: Array<{
				web?: { title?: string; uri?: string };
				image?: { title?: string; sourceUri?: string; imageUri?: string };
			}>;
		};
	}>;
	promptFeedback?: { blockReason?: string };
	usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
}

/** The user turn of a Gemini image request: reference images first, then the prompt. */
export function geminiImageContents(request: ImageGenerationRequest): Array<{ role: "user"; parts: GeminiPart[] }> {
	const inputImages = request.inputImages ?? [];
	for (const image of inputImages) validateImageInput(image);
	const parts: GeminiPart[] = inputImages.map(image => ({ inlineData: image }));
	if (request.mask) {
		if (!parts[0]) throw new AIError.ValidationError("A mask requires a base image.");
		validateImageInput(request.mask);
		parts[0].imageMetadata = { referenceType: "BASE_IMAGE" };
		parts.push({ inlineData: request.mask, imageMetadata: { referenceType: "MASK" } });
	}
	if (request.imageTask !== "upscale") parts.push({ text: request.prompt });
	return [{ role: "user", parts }];
}

/**
 * Collect images, text and usage from a response or its stream chunks: parts
 * within a response are separate paragraphs, chunks continue the same text,
 * and the last usage report stands.
 */
export function geminiImageResult(responses: Iterable<GeminiImageResponse>): ImageGenerationResult {
	const images: GeneratedImage[] = [];
	let text = "";
	const sources = new Set<string>();
	let reason: string | undefined;
	let wireUsage: GeminiImageResponse["usageMetadata"];
	for (const response of responses) {
		const textParts: string[] = [];
		reason = response.promptFeedback?.blockReason ?? reason;
		for (const candidate of response.candidates ?? []) {
			if (candidate.finishReason && candidate.finishReason !== "STOP") reason = candidate.finishReason;
			for (const part of candidate.content?.parts ?? []) {
				if (part.thought) continue;
				if (part.text) textParts.push(part.text);
				if (part.inlineData?.data && part.inlineData.mimeType) {
					const { data, mimeType } = part.inlineData;
					images.push({ data, mimeType: sniffBase64ImageMimeType(data) ?? mimeType });
				}
			}
			for (const { web, image } of candidate.groundingMetadata?.groundingChunks ?? []) {
				const uri = web?.uri ?? image?.sourceUri;
				if (uri) sources.add([web?.title ?? image?.title, uri, image?.imageUri].filter(Boolean).join(" — "));
			}
		}
		text += textParts.join("\n");
		wireUsage = response.usageMetadata ?? wireUsage;
	}
	text = text.trim();
	if (!images.length && reason) text = [text, reason].filter(Boolean).join("\n");
	if (sources.size) text = [text, "Sources:", ...sources].filter(Boolean).join("\n");
	const usage = usageFromWire(
		wireUsage
			? { input_tokens: wireUsage.promptTokenCount, output_tokens: wireUsage.candidatesTokenCount }
			: undefined,
	);
	return { images, ...(text ? { text } : {}), usage };
}

export async function generateGoogleImage(
	model: Model,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	const task = request.outputFormat === "svg" ? "svg_layering" : request.imageTask;
	const imageConfig =
		request.aspectRatio || request.imageSize || request.background || task
			? {
					aspectRatio: request.aspectRatio,
					imageSize: request.imageSize,
					background: request.background?.toUpperCase(),
					task: task?.toUpperCase(),
				}
			: undefined;
	const search = request.search;
	const svg = task === "svg_layering";
	const fetchImpl = options.fetch ?? fetch;
	const body = {
		contents: geminiImageContents(request),
		tools: search
			? [
					{
						googleSearch: {
							searchTypes: {
								webSearch: search !== "images" ? {} : undefined,
								imageSearch: search !== "web" ? {} : undefined,
							},
						},
					},
				]
			: undefined,
		generationConfig: {
			responseModalities: svg || search ? ["TEXT", "IMAGE"] : ["IMAGE"],
			imageConfig,
			responseFormat:
				request.outputFormat && !svg
					? { image: { mimeType: `IMAGE_${request.outputFormat.toUpperCase()}` } }
					: undefined,
			thinkingConfig: request.thinkingLevel ? { thinkingLevel: request.thinkingLevel.toUpperCase() } : undefined,
			...(request.count ? { candidateCount: request.count } : {}),
		},
	};
	const response = await withAuth(
		options.apiKey,
		async key => {
			const result = await fetchImpl(
				`${imageBaseUrl(model)}/models/${encodeURIComponent(model.requestModelId ?? model.id)}:generateContent`,
				{
					method: "POST",
					headers: {
						...(await modelHeaders(model, options.signal)),
						"Content-Type": "application/json",
						"x-goog-api-key": key,
					},
					body: JSON.stringify(body),
					signal: options.signal,
				},
			);
			const text = await result.text();
			if (!result.ok) {
				throw new ImageApiError(
					`${model.provider}/${model.id} image request failed (${result.status}): ${errorMessage(text)}`,
					result.status,
					{ headers: result.headers },
				);
			}
			try {
				return JSON.parse(text) as GeminiImageResponse;
			} catch (cause) {
				throw new AIError.ProviderResponseError("Gemini image API returned malformed JSON", {
					provider: model.provider,
					kind: "envelope",
					cause,
				});
			}
		},
		{ signal: options.signal },
	);
	return geminiImageResult([response]);
}
