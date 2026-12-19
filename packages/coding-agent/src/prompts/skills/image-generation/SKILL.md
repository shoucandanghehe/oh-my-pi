---
name: image-generation
description: Generate or edit images with generate_image. Use for portraits, anime characters, product shots, diagrams, typography, masks, visual inspection and delivery.
---

## Choose the canvas

- Start from the deliverable. Inspect supplied images and neighboring assets. Derive aspect ratio, safe areas and background from where the image will appear. Ask only when a missing choice materially changes the result.
- Icons: one distinctive silhouette, clean edges, contrast at the smallest target size. Wallpapers: reserve quiet space for UI. Banners: protect the focal point across crops. Series: approve one key frame before expanding it.
- Honor the user's model. Otherwise start with the image role. Query `models: true` for selectors and `info: "provider/id"` for transport options (`--models`, `--info provider/id` in Bash). Endpoint support varies. Keep the same model across revisions unless a change is agreed.
- For a wide poster, start with `size: "2K", aspect_ratio: "16:9"`. OpenAI Images requests 2048×1152; Gemini receives a native tier and ratio. Inspect the actual dimensions. For exact delivery dimensions, preserve the original and resize or crop a separate copy.
- OpenAI Images: specify exact pixels with `size` alone. Use `format` for the codec. For a cutout, try PNG with transparent background on a supporting model. Check `info` before setting `input_fidelity`; preserve identity and geometry explicitly in the prompt.
- Pick an output stem or a new file. Follow the returned `Original:` path: a Gemini JPEG may change a requested `.png` to `.jpg`. The shell may also save a smaller preview.

## Pick the route before choosing controls

- Check `--models` and `--info MODEL`. A provider may expose both subscription and API routes. Codex subscription rendering is host-selected. Antigravity and Factory subscriptions have their own controls. Use the native API for the following workflows.
- GPT Image 2.6: try Flare for iteration, Sunburst for intricate layouts. `complexity` controls planning, `quality` controls detail. Start with the requested quality; reserve `xhigh` and `max` for demanding finals. `4K` maps to 3840×2160 or 2160×3840. Use `--markup overlay.png` for same-size transparent annotations on input 1, or `--mask` for inpainting. Omit `input_fidelity`.
- GPT Images API: for a loop describe motion, fixed features and the seam; `--format gif --frame-count 6 --frame-duration-ms 200`. Inspect the saved animation, not just its first-frame preview. For editable vector artwork choose `--format svg`. When author selection is enabled, specify `--svg-model` (e.g. `gpt-6.2-sol` where available) and optionally `--svg-effort`. Inspect groups and paths; an SVG can contain raster elements.
- Nano Banana 3 API: `--task upscale --input source.jpg --size 4K` takes images alone and preserves their ratios. Use at least a 2K input for 8K. Use `--format svg` to obtain editable groups and a flattened PNG. Keep search separate from both tasks.
- Use `--layers 3 --input poster.png --prompt 'Background, subject, lettering'` for registered PNGs. Stack in returned order, background first. Check separation, transparency and registration. Use `--task cutout` for transparent extraction, `--task segmentation` for distinct solid colors per object. `--task depth` and `--task normals` generate estimated distance and camera-space RGB maps. Use original PNGs for pixel work.
- Nano Banana 3 hard masks: white edits, black protects; supply a binary PNG matching the oriented input. For pixel-exact preservation, composite the changed region back onto the original. Use `--search web`, `images` or `both` when current facts or visual references matter. Verify sources before relying on them.

## Compose one prompt

- Describe the intended use and the visual idea. Place the subject relative to the frame, specify viewpoint and depth, then material, light direction, palette and texture. Prefer concrete visual relationships to adjective lists.
- Text: quote exact copy, case and line breaks. Specify hierarchy, placement, contrast and clear margins. Request sharp, legible, correctly spelled text. For precise typesetting, generate the art with reserved space and typeset separately.
- References: inspect each input. Assign one role per image in order: “Image 1 defines the character and clothing. Use only the camera angle from image 2.” Name features that must stay unchanged.
- Edits: put the base first. Specify the local change, protected regions, lighting and contact shadows. For masked edits, check mask alignment and the endpoint's alpha convention. Keep an untouched source.
- For user uploads use the session's `attachment://N` reference. For a two-image edit: `generate_image --prompt 'Preserve image 1 lighthouse geometry. Use only the palette of image 2. Remove the lettering.' --input attachment://1 palette.png --output assets/beacon`.

## People and character continuity

- Portraits: frame the action first. Specify crop, gaze target, screen side, grip and contact. Example: “Waist up. Screen left: her right index finger passes through the cup handle, thumb resting on top. Screen right: her left hand holds a brush; leave a visible gap between tip and glaze.” Inspect handle openings, fingertip overlap and tool tips at full scale. Correct hand placement can still hide a broken grip.
- Anime series: establish one approved turnaround on a plain field. Specify equal scale, aligned feet, front / strict profile facing screen left / back. Define asymmetry in the character's own coordinates, then translate it for each camera angle. Check the strap from shoulder to opposite hip, which temple bears the clip, and which emblem belongs on the back. Fix contradictions before reusing the sheet.
- New shot: “Image 1 shows three views of ONE person. Make one full-bleed frame with one figure.” Restate the visible identity anchors. Specify camera height, direction of travel, leading foot, counter-swinging arm and space ahead. Give a hidden accessory permission to stay hidden. Inspect the pose and the costume separately.
- Two people sharing a prop: assign screen sides and distinct silhouettes. Describe contacts in spatial order, e.g. “Left to right on one handheld spyglass: her hand over the eyepiece, her palm underneath, his hand over the barrel, his palm under the rim. Clear air below.” If scenery duplicates the prop or adds a stand, solve the handoff against a plain wall, then add the setting in a separate pass. Recheck straps and accessories after the pose changes.

## Precision work

- Product mockups: separate artwork and palette inputs. Map each swatch to a named surface, specify which logo colors stay fixed, and distinguish solid inserts from holes. Check small dots, negative space and hue against the source. For exact branding, render a blank product and project the supplied artwork locally.
- UI and tables: send explicit headers and row-delimited records. Compare each cell, especially `0/O`, `1/I`, digit order, signs and decimal places. For one bad cell, identify row, column, old value and replacement (“first order ID: Q0-180 → Q0-108; final digits one, zero, eight”), then recheck adjacent cells. Typeset production data from source.
- Diagrams: give a node grid, directed edge list grouped by style, feedback routes and a crossing rule. Trace every arrowhead against the list, including returns and extra edges. For executable or maintainable diagrams, render the source graph directly.
- Local edits: when untouched pixels matter, align the edit with the original, composite only the changed region, then compare protected pixels. A visually stable thumbnail can conceal widespread drift.
- Glass: inspect the exterior, handle opening, body and highlights independently over dark and saturated backgrounds. Sample interior alpha: an empty hole and an opaque white fill both fail a translucent-glass brief. For a precise transmission value, build the material alpha locally.

## Choosing a first attempt

These are starting points from matched API trials, not subscription guarantees. All three models followed an explicit 12-edge diagram and reused one anime sheet for a running shot. Sunburst preserved small badge details and staged a four-hand exchange well; try it for coupled constraints. Flare corrected a transposed ID in a targeted edit. Nano Banana 3 changed the protected region least in a lid recolor, but added a background telescope in a busy handoff. Choose by the hardest constraint and inspect that detail before spending on resolution.

## Inspect and deliver

- Inspect the returned preview. Check identity, composition, lettering, object count, anatomy, reflections and unintended changes. For fine detail or alpha edges, inspect the original at target scale. Check actual file dimensions and format.
- For full bleed, specify that the ink reaches every edge; inspect all four margins. For transparent assets, check real alpha and composite over light and dark backgrounds to catch halos.
- Correct a local defect by editing the best original; change composition by revising the prompt. Reuse the saved path, never a compressed preview. Keep each revision at a new path. Respect the user's generation budget; avoid paid retries for local file operations.
- Deliver the selected file, its path and any meaningful deviations. For assets integrated into an app, inspect them in context.
