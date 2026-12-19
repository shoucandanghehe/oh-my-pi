{{selector}} ({% if subscription %}subscription{% else %}API{% endif %} · {{api}})
Request model: {{wire}}
Parameters: {{parameters}}
{% if formats %}Format: {{formats}}
{% endif %}{% if openAI %}{% if subscription %}The host chooses the image model. Canvas size is a hint.
{% else %}Quality: auto, low, medium, high{% if extendedQuality %}, xhigh, max{% endif %}. Background: auto, opaque, transparent.
{% endif %}Size: WIDTHxHEIGHT, auto, or 2K with {{ratios}}.
{% if uhd %}4K: 16:9 → 3840x2160, 9:16 → 2160x3840. Custom: edges divisible by 16, at most 3840; 655360–8294400 pixels, up to 3:1.
{% endif %}{% if markup %}Edit: use a transparent annotation PNG or a mask, never both.
{% endif %}{% if svg %}SVG: set svg_model when the project requires an author, optionally svg_effort. GIF: frame_count (2–16) and frame_duration_ms (20–2000).
{% endif %}{% elif banana %}Size: 1K, 2K, 4K, 8K. Background: auto, opaque, transparent. Mask: white edits, black preserves.
Tasks: upscale (images only), layers (3–6), cutout, segmentation, depth, normals. SVG includes a PNG preview. Search: web, images, both.
{% elif gemini %}Size: resolution tier, e.g. 2K.
{% endif %}Endpoint and account access determine which options are honored.