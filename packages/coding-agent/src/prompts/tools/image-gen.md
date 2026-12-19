Generate or edit images with the configured image role. Returns a preview and original file paths.

<instruction>
- Draw with `prompt`. For edits, name each input's role in order and what to preserve. Reuse the original path for revisions.
- Quote exact text; request sharp, legible, correctly spelled lettering.
- Wide 2K canvas: `size: "2K", aspect_ratio: "16:9"`. Use the returned `Original:` path; its extension follows the encoded image.
- Pin a specific `model` when requested. Discover selectors with `models: true`, inspect parameters with `info: "provider/id"`, or read the image-generation skill with `guide: true`.
- Check `info` for the selected route: subscriptions and native APIs differ. For SVG, GIF, masks, upscaling, layers, cutouts, dense maps or grounding, consult `guide` before drawing.
- Bash: `generate_image --prompt 'Replace the sky; preserve the skyline' --input city.png --output dusk.png`. Discovery: `--models`, `--info MODEL`, `--guide`.
</instruction>
