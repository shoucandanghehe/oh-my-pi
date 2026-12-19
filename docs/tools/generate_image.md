# generate_image

> Generate or edit images, inspect a preview, and keep the original for delivery or further edits.

## Source

- Entry: `packages/coding-agent/src/tools/image-gen.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/image-gen.md`
- Session injection: `packages/coding-agent/src/sdk.ts` (`createImageGenTool`)
- Provider transports: `packages/ai/src/images/`
- Image role/candidate resolution: `packages/coding-agent/src/config/model-roles.ts`, `packages/coding-agent/src/config/model-resolver.ts`

The custom tool is registered only when `generate_image.enabled=true` (default `false`) and the session's explicit tool filter, if any, requests `generate_image`. Toggling the setting reconciles it in the running session; a same-named extension tool takes precedence. It requests `write` approval, is non-strict, and emits no progress updates.

## Usage

```bash
generate_image --models
generate_image --info google/gemini-nano-banana-3
generate_image --guide
generate_image --prompt 'Use the uploaded sketch as the base. Keep the skyline.' --input attachment://1 --size 2K --aspect-ratio 16:9 --output assets/skyline
generate_image --prompt 'A watercolor lighthouse at dawn' --output assets/coast.png
generate_image --prompt 'Keep the lighthouse from image 1. Use the palette of image 2.' --input assets/coast.png palette.png --output assets/dusk.png
```

Discovery calls return text without generating images. `--models` lists the available image catalog, subject to offline restrictions. `--info` shows the wire id and parameters the transport can send; the endpoint determines accepted values. `--guide` reads the bundled image-generation skill.

## Native features by route

`--models` and `--info` distinguish subscription tools from API routes. The model's configured API matters even when both routes share one provider or name. The Codex subscription host selects its own renderer and treats size as a hint. Antigravity and Factory Droid use their own subscription protocols. Select a native API entry for the controls below.

### GPT Image

```bash
generate_image --model gpt-image-2.6-flare --prompt 'Night harbor panorama' --size 4K --quality xhigh --complexity medium --output harbor
generate_image --model gpt-image-2.6-sunburst --format gif --frame-count 6 --frame-duration-ms 200 --prompt 'A lighthouse beacon pulses in a seamless loop' --output beacon
generate_image --model gpt-image-2.6-flare --format svg --prompt 'A two-color lighthouse icon' --output icon
generate_image --model gpt-image-2.6-flare --input harbor.png --markup annotation.png --prompt 'Recolor the circled object red' --output revision
```

- [Images API](https://developers.openai.com/api/docs/guides/image-generation): 2.5 and 2.6 support `xhigh` and `max` quality, `4K` (3840×2160 or portrait 2160×3840) and transparent PNG `markup` aligned to the first input. Choose one of `mask` and `markup`. GPT Image 2 and newer omit legacy `input_fidelity`.
- 2.6 adds `complexity` (planning, independent of quality). The standalone Images API also accepts `gif` and `svg`. GIF previews show a still frame. SVG previews are rasterized locally. Projects with SVG model selection enabled require `--svg-model <author>` and accept optional `--svg-effort`. Choose a supported author for the endpoint.
- `--compression` applies to JPEG and WebP. Use PNG or WebP for transparent raster images.

### Nano Banana 3

```bash
generate_image --model google/gemini-nano-banana-3 --task upscale --input original.jpg --size 8K --output enlarged
generate_image --model google/gemini-nano-banana-3 --input original.jpg --layers 3 --prompt 'Background, lighthouse, lettering' --output scene
generate_image --model google/gemini-nano-banana-3 --input original.jpg --task cutout --prompt 'Only the lighthouse' --output tower
generate_image --model google/gemini-nano-banana-3 --input original.jpg --task normals --output normals
generate_image --model google/gemini-nano-banana-3 --format svg --prompt 'An editable maritime emblem' --output emblem
```

- [Gemini native image generation](https://ai.google.dev/gemini-api/docs/image-generation): use `size` 1K, 2K, 4K or 8K. `thinking_level` controls visual thinking. `search` enables web, images or both; inspect returned sources for relevance.
- `task: upscale` takes 1–14 images in order without text, aspect ratio, search or thinking. Target 2K, 4K or 8K; 8K requires at least a 2K-tier input. `format: svg` uses native SVG layering with a PNG companion. Run SVG and upscaling separately from search.
- `background: transparent` requests RGBA. A `mask` is a same-size binary PNG: white edits, black preserves. For exact preservation, compare against the original and composite the edit over it locally.
- Prompt-guided tasks request lossless PNG: `layers` (3–6 full-canvas layers, background first), `cutout`, `segmentation` (distinct instance colors), `depth` (rainbow distance estimates) and `normals` (camera-space RGB). Use `prompt` to identify subjects and layer order. Verify alignment and counts; these are model predictions.

## Inputs

- `prompt`: complete generation or edit instructions, required to draw. Include the former `subject`, `action`, `scene`, `composition`, `lighting`, `style`, `text` and `changes` in the prompt. Quote exact lettering.
- `model`: optional image selector, preferably `provider/id`.
- `input`: ordered array of paths, session attachments (`attachment://1`), or `data:image/...;base64,...` strings. Replace old `{path}` entries with the path and `{data, mime_type}` with a data URL. Refer to the images by number.
- `size`: replaces `image_size`. Gemini receives a native resolution tier. OpenAI accepts `auto`, explicit pixels (`1536x1024`), or a `2K` preset (square unless a ratio is specified).
- `aspect_ratio`: composition ratio. Gemini accepts it alongside the resolution tier. For OpenAI use it alone or with a supported preset. For example, `16:9` requests `1536x864` by itself or `2048x1152` with `2K`.
- OpenAI image options: `quality`, `background`, `format`, numeric `compression`. Edits accept `mask` (path or session attachment for the first input) and `input_fidelity` where supported. The Codex Images route for GPT Image 2.6 Flare rejects `input_fidelity` before upload.
- `output`: new filename or stem under the session working directory. Parent directories are created as needed. Original bytes are preserved: a JPEG returned for `poster.png` is saved as `poster.jpg`. Follow the returned `Original:` paths. Batches use `stem-1.png`, `stem-2.png`, etc. An SVG and its preview share the stem. Existing files are protected. Omit `output` for temporary files.
- Discovery: `models: true`, `info: "provider/id"` or `guide: true` instead of a drawing request.

## Outputs

The first content block reports the provider, model, elapsed time, original file paths, sizes, MIME types, byte counts and reported quality when available. Image blocks contain previews. `details` includes `provider`, `model`, `durationMs`, `imageCount`, `imagePaths`, `responseText` and `usage`. Reuse `imagePaths` for edits; original bytes are preserved even when the returned dimensions differ from the request.

## Flow

1. The SDK binds `generate_image` to the calling session when the feature gate and tool filter allow it.
2. A request with `model` resolves that selector against available catalog models of kind `image` and attempts only the selected model. Without it, candidates are ordered as explicitly configured image-role/fallback entries, the active model's configured `imageModel` target and then the active model itself when it supports hosted images, then non-explicit role-chain defaults. Duplicate provider/model entries are removed. `retry.fallbackChains.image: []` removes fallback selectors from the role chain, but does not suppress the active model's image candidates.
3. The tool skips unsupported transports, unavailable credentials and missing hosted carriers. Once a request is sent, failures are reported without trying a different model.
4. Local paths resolve relative to the session working directory. Each file must be a supported image up to 35 MiB. Inline data URLs have no separate tool-level size cap.
5. The selected catalog model's `api` determines the transport:
   - `openai-images`: OpenAI-compatible `/images/generations` and `/images/edits`. OpenAI and catalog models marked for multipart upload use form data. xAI and xAI OAuth use their own JSON format. Other providers receive JSON `images: [{ image_url: "data:…" }]`. A `404` from the edit endpoint retries the same model's generation endpoint unless the edit uses a mask or input fidelity.
   - `openrouter-images`: OpenRouter's native `/images` endpoint, not chat completions. The catalog's request model id is sent directly, for example `google/gemini-nano-banana-3` for selector `openrouter/google/gemini-nano-banana-3`.
   - `google-generative-ai`: Gemini `:generateContent`, with text and image modalities for grounded and layered SVG requests.
   - `openai-responses`: OpenAI hosted Responses image generation.
   - `openai-codex-responses`: ChatGPT/Codex hosted Responses image generation through a connected subscription.
   - `antigravity-acp`: a one-shot `agy acp` session (Antigravity CLI login) whose only tool is agy's built-in `generate_image`; reference images are written to a temporary directory and passed as `ImagePaths`, and the saved images are read back from the conversation's brain directory, which is then deleted. Google picks the image model server-side (Nano Banana 3 since 2026-12-08).
6. Hosted Responses use a same-provider `hostedImage` carrier: the selected model itself if capable, then the active model, then the lowest-input-cost available carrier. The host chooses the image model for Codex or a chat model carrying its own request. WebP is the default hosted format.

## Limits and failures

- Generation honors cancellation and a five-minute request timeout. Empty image responses surface the provider's explanation. A save failure reports recovery paths when the originals could be saved to temporary storage.
- xAI accepts up to three edit references.
- Prompts and references are sent to the selected endpoint. OpenRouter and xAI image URLs in responses are downloaded before saving. Usage is recorded in the session.
