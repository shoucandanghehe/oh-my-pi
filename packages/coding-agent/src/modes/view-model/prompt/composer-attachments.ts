import { legacyVisionRanges } from "../../../atoms/legacy";

/** Marker for the Nth attached image or video preview: `[Image #N, WxH]`, or `[Image #N]` without dims. */
export function formatVisionMarker(
	kind: "image" | "video",
	n: number,
	dims?: { width: number; height: number },
): string {
	const label = `${kind === "video" ? "Video" : "Image"} #${n}`;
	return dims ? `[${label}, ${dims.width}x${dims.height}]` : `[${label}]`;
}

/** An image or video marker in a text: its `[from, to)` and the attachment it names (`#n`, from 1). */
export interface VisionMarkerRange {
	readonly from: number;
	readonly to: number;
	readonly kind: "image" | "video";
	readonly n: number;
}

/** Each image/video marker in `text` that names one of the first `count` attachments. */
export function visionMarkerRanges(text: string, count: number): VisionMarkerRange[] {
	if (count === 0) return [];
	const ranges: VisionMarkerRange[] = [];
	let end = 0;
	for (const { from, to, atom } of legacyVisionRanges(text)) {
		// XML paths may themselves contain bracket markers; they aren't more attachments.
		if (from < end) continue;
		end = to;
		if (atom.type !== "audio" && atom.n <= count) ranges.push({ from, to, kind: atom.type, n: atom.n });
	}
	return ranges;
}

/** Rewrite the reference while preserving its spelling, dimensions and source path. */
function remapMarkers(text: string, ranges: readonly VisionMarkerRange[], numberFor: (old: number) => number): string {
	let result = "";
	let start = 0;
	for (const { from, to, n } of ranges) {
		const next = numberFor(n);
		if (n === next) continue;
		const marker = text.slice(from, to);
		result += text.slice(start, from);
		result += marker.startsWith("<")
			? marker.replace(/id="\d+/, `id="${next}`)
			: marker.replace(/ #\d+/, ` #${next}`).replace(/ attachment:\/\/\d+$/, ` attachment://${next}`);
		start = to;
	}
	return result + text.slice(start);
}

/**
 * Offsets image marker indices, including matching `attachment://` references. With `imageCount`,
 * markers above it are left alone: like `compactImageMarkers`, they are not this text's attachments.
 */
export function shiftImageMarkers(text: string, offset: number, imageCount?: number): string {
	if (offset === 0 || imageCount === 0) return text;
	return remapMarkers(text, visionMarkerRanges(text, imageCount ?? Infinity), n => n + offset);
}

/**
 * Drops unreferenced vision attachments from a submission and densely remaps
 * retained image/video markers. Returns `null` when no compaction is needed.
 * With `byAppearance`, retained markers are also renumbered in the order they first
 * appear, for editors whose images attach out of order (concurrent path loads).
 */
export function compactImageMarkers(
	text: string,
	imageCount: number,
	options?: { byAppearance?: boolean },
): { text: string; keep: number[] } | null {
	if (imageCount === 0) return null;
	const ranges = visionMarkerRanges(text, imageCount);
	const referenced = new Set(ranges.map(range => range.n));
	const keep = options?.byAppearance ? [...referenced] : [...referenced].sort((a, b) => a - b);
	if (keep.length === imageCount && keep.every((n, i) => n === i + 1)) return null;
	const remap = new Map(keep.map((n, i) => [n, i + 1]));
	const rewritten = remapMarkers(text, ranges, n => remap.get(n)!);
	return { text: rewritten, keep: keep.map(n => n - 1) };
}
