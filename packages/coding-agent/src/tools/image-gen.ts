import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import {
	generateImage,
	type ImageContent,
	type ImageGenerationRequest,
	type ImageGenerationResult,
	isImageGenerationApi,
	type Model,
	OPENAI_IMAGE_SIZES,
	resolveOpenAIImageSize,
	usesXaiImageProtocol,
} from "@oh-my-pi/pi-ai";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { getEffectiveTokenCost } from "@oh-my-pi/pi-catalog/models";
import { isEnoent, logger, parseImageMetadata, prompt, ptree, truncate, untilAborted } from "@oh-my-pi/pi-utils";
import { pathIsWithin } from "@oh-my-pi/pi-utils/dirs";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { type RoleChainCandidate, resolveModelRoleValue, resolveRoleChain } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import { isAuthenticated, type ModelRegistry } from "../config/model-registry";
import { settings } from "../config/settings";
import type { CustomTool } from "../extensibility/custom-tools/types";
import { InternalUrlRouter, sessionResolveContext } from "../internal-urls";
import imageGuide from "../prompts/skills/image-generation/SKILL.md" with { type: "text" };
import imageGenDescription from "../prompts/tools/image-gen.md" with { type: "text" };
import imageInfo from "../prompts/tools/image-info.md" with { type: "text" };
import imageTaskPrompt from "../prompts/tools/image-task.md" with { type: "text" };
import { journalCompletion } from "../session/model-usage-journal";
import { resolveConfiguredModelTarget } from "../session/role-models";
import { loadSvgImageInput } from "../utils/image-loading";
import { resizeImage } from "../utils/image-resize";
import { imageOutputPath, saveMediaToTemp } from "../utils/image-temp";
import { resolveReadPath, resolveToCwd, specialFileKind } from "./path-utils";
import { enforcePlanModeWrite } from "./plan-mode-guard";
import type { ToolSession } from "./registry";
import { ToolError } from "./tool-errors";

// Google recommends at least 300 seconds for SVG layering and high-resolution upscaling.
const IMAGE_TIMEOUT = 5 * 60 * 1000;
const MAX_IMAGE_SIZE = 35 * 1024 * 1024;
/** 单条失败原因的字符上限：网关 HTML 错误页等原始响应体不应整段进入模型与 TUI。 */
const MAX_FAILURE_REASON_CHARS = 300;

export const imageGenSchema = type({
	"prompt?": type("string").describe("Generation or edit instructions; omit for direct upscaling"),
	"task?": type('"upscale" | "layers" | "cutout" | "segmentation" | "depth" | "normals"').describe(
		"Native or guided image task; omit for ordinary drawing and editing",
	),
	"layers?": type("3 | 4 | 5 | 6").describe("Total full-canvas layers including the background"),
	"search?": type('"web" | "images" | "both"').describe("Ground the image in Google search results"),
	"thinking_level?": type('"minimal" | "low" | "medium" | "high"').describe("Gemini visual thinking"),
	"model?": type("string").describe("Image model selector; defaults to the image role"),
	"input?": type("string[]").describe("Ordered references: file paths, attachment://1 or image data URLs"),
	"mask?": type("string").describe("Mask image path for editing the first input"),
	"markup?": type("string").describe("Transparent annotation PNG overlay for the first input"),
	"complexity?": type('"low" | "medium" | "high"').describe("GPT Image planning effort"),
	"frame_count?": type("number").describe("Animated GIF frames (2–16)"),
	"frame_duration_ms?": type("number").describe("GIF milliseconds per frame (20–2000)"),
	"svg_model?": type("string").describe("SVG author model for projects with model selection enabled"),
	"svg_effort?": type('"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"').describe(
		"Reasoning effort of the SVG author",
	),
	"aspect_ratio?": type("string").describe("Composition ratio, e.g. 16:9"),
	"size?": type("string").describe("2K or 4K with aspect_ratio, explicit OpenAI pixels, or Gemini tier up to 8K"),
	"quality?": type("string").describe("Native rendering quality"),
	"background?": type("string").describe("Native background mode"),
	"format?": type('"png" | "jpeg" | "webp" | "svg" | "gif"').describe("Output codec; inspect model support with info"),
	"compression?": type("number").describe("Output compression"),
	"input_fidelity?": type("string").describe("Reference fidelity for edits"),
	"output?": type("string").describe(
		"New file under the session directory for the original; defaults to a temporary path",
	),
	"models?": type("boolean").describe("List configured image models without probing endpoints"),
	"info?": type("string").describe("Inspect a model's image interface without generating"),
	"guide?": type("boolean").describe("Read the image-generation skill without generating"),
});
export type ImageGenParams = typeof imageGenSchema.infer;

interface ImageGenToolDetails {
	provider: string;
	model: string;
	imageCount: number;
	imagePaths: string[];
	responseText?: string;
	usage?: ImageGenerationResult["usage"];
	durationMs: number;
}

const imageControls = [
	"quality",
	"background",
	"format",
	"compression",
	"mask",
	"input_fidelity",
	"complexity",
	"markup",
	"frame_count",
	"frame_duration_ms",
	"svg_model",
	"svg_effort",
	"task",
	"layers",
	"search",
	"thinking_level",
] as const;
const pixelRatios = Object.keys(OPENAI_IMAGE_SIZES);

function imageInterface(model: Model) {
	const openAI =
		model.api === "openai-responses" ||
		model.api === "openai-codex-responses" ||
		(model.api === "openai-images" && !usesXaiImageProtocol(model));
	const gemini = model.api === "google-generative-ai";
	const size = model.api !== "antigravity-acp";
	const policy = resolveCatalogPolicy(model);
	const features: readonly unknown[] = Array.isArray(policy.imageGenerationFeatures)
		? policy.imageGenerationFeatures
		: [];
	const banana = features.includes("native-tasks");
	const uhd = features.includes("4k");
	const extendedQuality = features.includes("extended-quality");
	const subscription = model.api === "openai-codex-responses" || model.api === "antigravity-acp";
	const options: (typeof imageControls)[number][] = [];
	const formats: string[] = [];
	if (banana) {
		options.push("format", "background", "mask", "task", "layers", "search", "thinking_level");
		formats.push("png", "jpeg");
	} else if (openAI && !subscription) {
		options.push("quality", "background", "format", "compression", "mask");
		if (policy.imageInputFidelity !== false) options.push("input_fidelity");
		if (features.includes("complexity")) options.push("complexity");
		if (features.includes("markup")) options.push("markup");
		formats.push("png", "jpeg", "webp");
		if (features.includes("svg")) options.push("svg_model", "svg_effort");
		if (features.includes("gif")) {
			options.push("frame_count", "frame_duration_ms");
			formats.push("gif");
		}
	}
	if (features.includes("svg")) formats.push("svg");
	return { openAI, gemini, size, options, formats, banana, uhd, extendedQuality, subscription };
}

async function loadImageFromPath(
	imagePath: string,
	cwd: string,
	session?: ToolSession,
): Promise<{ data: string; mimeType: string }> {
	const resolved =
		session && imagePath.startsWith("attachment://")
			? await InternalUrlRouter.instance().requireLocal(imagePath, "read", sessionResolveContext(session))
			: await resolveReadPath(imagePath, cwd);
	try {
		const stat = await fs.stat(resolved);
		const kind = specialFileKind(stat);
		if (kind) throw new Error(`Cannot load '${imagePath}': it is a ${kind}, not a regular file or directory.`);
		if (stat.size > MAX_IMAGE_SIZE) throw new Error(`Image file too large: ${imagePath}`);
		const buffer = await Bun.file(resolved).bytes();
		if (buffer.length > MAX_IMAGE_SIZE) throw new Error(`Image file too large: ${imagePath}`);
		const mimeType = parseImageMetadata(buffer)?.mimeType;
		if (!mimeType) throw new Error(`Unsupported image type: ${imagePath}`);
		return { data: buffer.toBase64(), mimeType };
	} catch (error) {
		if (isEnoent(error)) throw new Error(`Image file not found: ${imagePath}`);
		throw error;
	}
}

/**
 * Chat model that relays a hosted Responses image model's `image_generation`
 * call: the session model when it can carry the tool on the same provider,
 * otherwise the cheapest available carrier there.
 */
function resolveHostedImageCarrier(
	modelRegistry: ModelRegistry,
	selectedModel: Model,
	activeModel: Model | undefined,
): Model | undefined {
	if (activeModel?.provider === selectedModel.provider && activeModel.hostedImage) return activeModel;
	let carrier: Model | undefined;
	let carrierInput = Infinity;
	for (const model of modelRegistry.getAvailable()) {
		if (model.provider !== selectedModel.provider || !model.hostedImage) continue;
		const input = getEffectiveTokenCost(model.cost).input;
		if (!carrier || input < carrierInput) {
			carrier = model;
			carrierInput = input;
		}
	}
	return carrier;
}

/**
 * Default image candidates: explicit role entries first, then the session's
 * own provider (its `imageModel` swap, then the session model itself when it
 * carries the hosted image tool), then the remaining built-in chain.
 */
function defaultImageCandidates(chain: RoleChainCandidate[], sessionModel: Model | undefined, pool: Model[]): Model[] {
	const sessionCandidates = sessionModel
		? [
				resolveConfiguredModelTarget(sessionModel.imageModel, sessionModel, pool),
				sessionModel.hostedImage ? sessionModel : undefined,
			]
		: [];
	const ordered = [
		...chain.filter(candidate => candidate.explicit).map(candidate => candidate.model),
		...sessionCandidates,
		...chain.filter(candidate => !candidate.explicit).map(candidate => candidate.model),
	];
	const seen = new Set<string>();
	return ordered.filter((model): model is Model => {
		if (!model) return false;
		const key = `${model.provider}/${model.id}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

async function buildToolResult(
	model: Model,
	generated: ImageGenerationResult,
	durationMs: number,
	output: string | undefined,
	requestedSize: string | undefined,
	params: ImageGenParams,
): Promise<AgentToolResult<ImageGenToolDetails, ImageGenParams>> {
	// Hosted backends may run a different model than the selected catalog entry; report what actually ran.
	const ranModel = generated.model ?? model.id;
	if (generated.images.length === 0) {
		throw new ToolError(
			`${model.provider}/${ranModel} returned no image.${generated.text ? `\n\n${generated.text}` : ""}`,
		);
	}
	const hasSvg = generated.images.some(image => image.mimeType === "image/svg+xml");
	const hasPng = generated.images.some(image => image.mimeType === "image/png");
	const imagePaths: string[] = [];
	if (output) {
		const { dir, name, ext } = path.parse(output);
		try {
			await fs.mkdir(dir, { recursive: true });
			for (const [index, image] of generated.images.entries()) {
				// A layered SVG and its PNG share one stem. Raster batches keep response order.
				const numbered = generated.images.length > 1 && !(hasSvg && hasPng && generated.images.length === 2);
				const file = numbered ? path.join(dir, `${name}-${index + 1}${ext}`) : output;
				const target = imageOutputPath(file, image.mimeType);
				await fs.writeFile(target, Buffer.from(image.data, "base64"), { flag: "wx" });
				imagePaths.push(target);
			}
		} catch (error) {
			const saved = await saveMediaToTemp(generated.images.slice(imagePaths.length));
			throw new ToolError(`Generated original(s): ${[...imagePaths, ...saved].join(", ")}. Save failed: ${error}`);
		}
	} else {
		imagePaths.push(...(await saveMediaToTemp(generated.images)));
	}
	const modelLine =
		ranModel === model.id ? `Model: ${ranModel}` : `Model: ${ranModel} (catalog entry ${model.provider}/${model.id})`;
	const lines = [
		`Provider: ${model.provider}`,
		modelLine,
		`Generated ${imagePaths.length} image(s) in ${(durationMs / 1000).toFixed(1)}s:`,
	];
	if (requestedSize && requestedSize !== "auto") lines.push(`Requested size: ${requestedSize}`);
	if (params.format === "svg" && !hasSvg)
		lines.push("The endpoint returned raster output only; the requested SVG is missing.");
	if (params.format === "gif" && !generated.images.some(image => image.mimeType === "image/gif"))
		lines.push("The endpoint did not return the requested GIF.");
	const expected = params.layers ?? (params.task === "upscale" ? params.input?.length : undefined);
	if (expected && expected !== generated.images.length)
		lines.push(`Expected ${expected} images; received ${generated.images.length}.`);
	if (output && imagePaths.length === 1 && path.extname(output) && output !== imagePaths[0]) {
		lines.push(`Adjusted extension to match ${generated.images[0]!.mimeType}.`);
	}
	const images: ImageContent[] = [];
	for (const [index, image] of generated.images.entries()) {
		const { data, mimeType, quality } = image;
		const original = imagePaths[index]!;
		let size = image.size;
		try {
			if (mimeType === "image/svg+xml") {
				if (!hasPng) {
					const raster = await loadSvgImageInput({
						path: original,
						resolvedPath: original,
						cwd: path.dirname(original),
						autoResize: true,
					});
					if (raster) images.push({ type: "image", data: raster.data, mimeType: raster.mimeType });
				}
			} else {
				const preview = await resizeImage(
					mimeType === "image/gif"
						? await new Bun.Image(Buffer.from(data, "base64")).png().bytes()
						: { type: "image", data, mimeType },
					{ minDimension: 1 },
				);
				if (preview.originalWidth) size = `${preview.originalWidth}x${preview.originalHeight}`;
				images.push({ type: "image", data: preview.data, mimeType: preview.mimeType });
			}
		} catch (error) {
			lines.push(`Preview failed for ${original}: ${error}`);
		}
		const meta = [size, quality && `quality ${quality}`, mimeType, `${Buffer.byteLength(data, "base64")} bytes`]
			.filter(Boolean)
			.join(", ");
		lines.push(`Original: ${original} (${meta})`);
	}
	if (generated.text) lines.push("", generated.text.trim());
	return {
		content: [{ type: "text", text: lines.join("\n") }, ...images],
		details: {
			provider: model.provider,
			model: ranModel,
			imageCount: generated.images.length,
			imagePaths,
			responseText: generated.text,
			usage: generated.usage,
			durationMs,
		},
	};
}

/** `model` with headers resolved through the registry at request time. */
function withRegistryHeaders(model: Model, registry: ModelRegistry): Model {
	return { ...model, resolveHeaders: (signal?: AbortSignal) => registry.resolveModelHeaders(model, signal) };
}

export function createImageGenTool(session?: ToolSession): CustomTool<typeof imageGenSchema, ImageGenToolDetails> {
	return {
		name: "generate_image",
		label: "GenerateImage",
		strict: false,
		approval: "write",
		description: prompt.render(imageGenDescription),
		parameters: imageGenSchema,
		async execute(_toolCallId, params, _onUpdate, ctx, signal) {
			return untilAborted(signal, async () => {
				if (params.guide) return { content: [{ type: "text", text: imageGuide }] };
				const sessionId = ctx.sessionManager.getSessionId();
				const requestSignal = ptree.combineSignals(signal, IMAGE_TIMEOUT);
				const effectiveSettings = ctx.settings ?? session?.settings ?? settings;
				const registry = ctx.modelRegistry;
				if (registry.sessionModelLock?.())
					throw new ToolError("Image generation requires a separate model. Use /model unlock first.");
				const pool = roleCandidatePool("image", effectiveSettings, registry);
				const offline = cfgOffline.get(effectiveSettings);
				const activeProvider = ctx.model?.provider;
				const selector = params.models ? undefined : (params.info ?? params.model);
				let candidates: Model[];
				if (selector !== undefined) {
					const selected = resolveModelRoleValue(selector, pool, { settings: effectiveSettings }).model;
					if (!selected) throw new ToolError(`Unknown image model: ${selector}. List models with --models.`);
					if (params.info !== undefined) {
						const { openAI, gemini, size, options, formats, banana, uhd, extendedQuality, subscription } =
							imageInterface(selected);
						const text = prompt.render(imageInfo, {
							selector: `${selected.provider}/${selected.id}`,
							subscription,
							api: selected.api,
							wire: selected.requestModelId ?? selected.id,
							parameters: [
								"prompt",
								"input",
								"output",
								"aspect_ratio",
								...(size ? ["size"] : []),
								...options,
							].join(", "),
							formats: formats.join(", "),
							openAI,
							gemini,
							banana,
							uhd,
							extendedQuality,
							ratios: pixelRatios.join(", "),
							markup: options.includes("markup"),
							svg: options.includes("svg_model"),
						});
						return { content: [{ type: "text", text }] };
					}
					candidates = [selected];
				} else {
					candidates = defaultImageCandidates(resolveRoleChain("image", effectiveSettings, pool), ctx.model, pool);
				}
				if (params.models) {
					const available = pool.filter(
						model => isImageGenerationApi(model.api) && (!offline || model.provider === activeProvider),
					);
					const preferred = candidates.find(model => available.includes(model));
					const list = available.map(
						model =>
							`${model.provider}/${model.id}${model === preferred ? " (default)" : ""} · ${imageInterface(model).subscription ? "subscription" : "API"} · ${model.api}`,
					);
					return {
						content: [
							{
								type: "text",
								text: list.length
									? `Image catalog (endpoint availability unverified):\n${list.join("\n")}`
									: "No available image models.",
							},
						],
					};
				}
				const task = params.task ?? (params.layers ? "layers" : undefined);
				if (!task && !params.prompt?.trim())
					throw new ToolError("Supply a prompt or use --models, --info MODEL or --guide.");
				if ((task || params.mask || params.markup || params.input_fidelity) && !params.input?.length)
					throw new ToolError("Image tasks, overlays and input_fidelity require an input image.");
				if (params.mask && params.markup) throw new ToolError("Choose either mask or markup.");
				if (params.layers && task !== "layers") throw new ToolError("layers requires the layers task.");
				if (
					task === "upscale" &&
					(params.prompt || params.aspect_ratio || params.search || params.mask || params.thinking_level)
				)
					throw new ToolError(
						"Upscale accepts images and a target size without a prompt, ratio, mask, search or thinking.",
					);
				if (task && task !== "upscale" && params.format && params.format !== "png")
					throw new ToolError(`${task} requires lossless PNG output.`);
				if (params.format !== "gif" && (params.frame_count !== undefined || params.frame_duration_ms !== undefined))
					throw new ToolError("frame_count and frame_duration_ms require GIF output.");
				if (params.svg_model && params.format !== "svg") throw new ToolError("svg_model requires SVG output.");
				if (params.svg_effort && !params.svg_model) throw new ToolError("svg_effort requires svg_model.");
				if (params.compression !== undefined && (params.format === "svg" || params.format === "gif"))
					throw new ToolError("SVG and GIF do not support output compression.");
				const cwd = ctx.sessionManager.getCwd();
				const output = params.output && resolveToCwd(params.output, cwd);
				if (output) {
					if (session) await enforcePlanModeWrite(session, output, { op: "create", signal });
					if (!pathIsWithin(cwd, path.dirname(output), { throughMissing: true }))
						throw new ToolError(`Output must be inside ${cwd}.`);
					if (await Bun.file(output).exists()) throw new ToolError(`Output already exists: ${output}`);
				}
				const skipped: string[] = [];
				const authenticated = async (model: Model) =>
					isAuthenticated(await registry.getApiKey(model, sessionId, { signal: requestSignal }));
				for (const model of candidates) {
					const label = `${model.provider}/${model.id}`;
					if (offline && (!activeProvider || model.provider !== activeProvider)) {
						skipped.push(`${label} (offline provider restriction)`);
						continue;
					}
					if (!isImageGenerationApi(model.api)) {
						logger.warn("Skipping unsupported image model API", {
							provider: model.provider,
							model: model.id,
							api: model.api,
						});
						skipped.push(`${label} (unsupported ${model.api})`);
						continue;
					}
					if (!(await authenticated(model))) {
						skipped.push(`${label} (credentials unavailable)`);
						continue;
					}

					let carrier: Model | undefined;
					if (model.api === "openai-responses" || model.api === "openai-codex-responses") {
						carrier = model.hostedImage ? model : resolveHostedImageCarrier(registry, model, ctx.model);
						if (!carrier) {
							skipped.push(`${label} (hosted chat carrier unavailable)`);
							continue;
						}
						if (offline && carrier.provider !== activeProvider) {
							skipped.push(`${carrier.provider}/${carrier.id} (offline provider restriction)`);
							continue;
						}
						if (!(await authenticated(carrier))) {
							skipped.push(`${label} (carrier credentials unavailable)`);
							continue;
						}
					}

					const { openAI, gemini, size, options, formats, banana, uhd, subscription } = imageInterface(model);
					const unsupported = imageControls.find(key => params[key] !== undefined && !options.includes(key));
					if (unsupported) throw new ToolError(`${label}: ${unsupported} is unsupported. See --info ${label}.`);
					if (params.format && !formats.includes(params.format))
						throw new ToolError(`${label}: choose ${formats.join(", ")}.`);
					if (banana && params.format === "svg" && (params.search || task))
						throw new ToolError("Gemini SVG layering runs separately from search and raster tasks.");
					if (banana && params.background === "transparent" && params.format === "jpeg")
						throw new ToolError("Use PNG for transparency.");
					if (task === "layers" && params.background && params.background !== "auto")
						throw new ToolError("Use auto background for a filled base and transparent foreground layers.");
					if (task === "cutout" && params.background === "opaque")
						throw new ToolError("Cutouts require transparency.");
					if (params.size?.toUpperCase() === "4K" && openAI && !uhd)
						throw new ToolError(`${label}: the 4K preset requires the GPT Image 2.5 or 2.6 API.`);
					if (subscription && params.size?.toUpperCase() === "8K")
						throw new ToolError(`${label}: 8K requires the native API.`);
					if (params.size && !size) throw new ToolError(`${label}: size is unsupported.`);
					if (openAI && params.aspect_ratio && !pixelRatios.includes(params.aspect_ratio)) {
						throw new ToolError(
							`${label}: use aspect_ratio ${pixelRatios.join(", ")} or specify size as WIDTHxHEIGHT.`,
						);
					}
					if (openAI && params.size && !/^[24]K$/i.test(params.size)) {
						if (params.aspect_ratio)
							throw new ToolError(
								`${label}: combine aspect_ratio with a resolution preset or omit it for exact dimensions.`,
							);
						if (!/^(?:auto|\d+x\d+)$/.test(params.size))
							throw new ToolError(`${label}: use ${uhd ? "4K, " : ""}2K, WIDTHxHEIGHT or auto for size.`);
					}
					if (gemini && params.size && /^\d+x\d+$/.test(params.size))
						throw new ToolError(`${label}: use a resolution tier for size and aspect_ratio for composition.`);
					const inputImages: ImageGenerationRequest["inputImages"] = [];
					for (const input of params.input ?? []) {
						const url = input.match(/^data:([^;]+);base64,(.+)$/);
						inputImages.push(
							url ? { data: url[2]!, mimeType: url[1]! } : await loadImageFromPath(input, cwd, session),
						);
					}
					const requestedSize = openAI
						? resolveOpenAIImageSize(params.aspect_ratio, params.size)
						: gemini
							? params.size?.toUpperCase()
							: params.size;
					const request: ImageGenerationRequest = {
						prompt:
							task && task !== "upscale"
								? prompt.render(imageTaskPrompt, {
										task,
										layers: params.layers ?? "3 to 6",
										instructions: params.prompt ?? "",
									})
								: (params.prompt ?? ""),
						imageTask: task === "upscale" ? "upscale" : undefined,
						search: params.search,
						thinkingLevel: params.thinking_level,
						complexity: params.complexity,
						frameCount: params.frame_count,
						frameDurationMs: params.frame_duration_ms,
						svgModel: params.svg_model,
						svgReasoningEffort: params.svg_effort,
						markup: params.markup ? await loadImageFromPath(params.markup, cwd, session) : undefined,
						inputImages,
						aspectRatio: params.aspect_ratio,
						imageSize: params.size ? requestedSize : undefined,
						quality: params.quality,
						background: task === "cutout" ? "transparent" : params.background,
						outputFormat: task && task !== "upscale" ? "png" : params.format,
						outputCompression: params.compression,
						inputFidelity: params.input_fidelity,
						mask: params.mask ? await loadImageFromPath(params.mask, cwd, session) : undefined,
						count: 1,
					};
					// The tool result's `details.usage` is display-only: session totals never sum it, so the request is
					// journaled here. Usage only: the result already names the images. The context types its manager
					// read-only; the session manager behind it journals, a worker child's snapshot view is skipped.
					const journal = journalCompletion(ctx.sessionManager, {
						purpose: "image-gen",
						role: "image",
						usageOnly: true,
					});
					try {
						const started = performance.now();
						const result = await generateImage(withRegistryHeaders(model, registry), request, {
							apiKey: registry.resolver(carrier ?? model, sessionId),
							fetch: ctx.fetch ?? fetch,
							signal: requestSignal,
							carrier: carrier && withRegistryHeaders(carrier, registry),
							sessionId,
						});
						const durationMs = Math.round(performance.now() - started);
						journal?.({
							role: "assistant",
							content: [],
							api: model.api,
							provider: model.provider,
							model: result.model ?? model.id,
							usage: result.usage,
							stopReason: "stop",
							timestamp: Date.now(),
							duration: durationMs,
						});
						return buildToolResult(model, result, durationMs, output, requestedSize, params);
					} catch (error) {
						if (!(error instanceof ProviderHttpError) || requestSignal?.aborted) throw error;
						const message = truncate(error.message.replace(/\s+/g, " ").trim(), MAX_FAILURE_REASON_CHARS);
						throw new ToolError(message.startsWith(label) ? message : `${label}: ${message}`);
					}
				}
				throw new ToolError(
					`No usable image model. ${skipped.join("; ") || "Check the image role and credentials."}`,
				);
			});
		},
	};
}

export const imageGenTool = createImageGenTool();

export async function getImageGenTools(
	_modelRegistry?: ModelRegistry,
	_activeModel?: Model,
): Promise<Array<CustomTool<typeof imageGenSchema, ImageGenToolDetails>>> {
	return [imageGenTool];
}

export const getImageGenToolsWithRegistry: (
	modelRegistry: ModelRegistry,
	activeModel?: Model,
) => Promise<Array<CustomTool<typeof imageGenSchema, ImageGenToolDetails>>> = getImageGenTools;
