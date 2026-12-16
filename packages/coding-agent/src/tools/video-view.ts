import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import description from "../prompts/tools/video-view.md" with { type: "text" };
import { executeVideoView, MAX_VIDEO_INLINE_BYTES } from "../utils/video-read";
import type { ToolSession } from "./registry";
import { ToolError } from "./tool-errors";

const dimension = type("16 <= number.integer <= 2048");
const videoViewSchema = type({
	source_ref: "1 <= string <= 1024",
	"start?": "number >= 0",
	"end?": "number > 0 | null",
	"fps?": "0 < number <= 60",
	"modalities?": type("('frames' | 'audio')[]").atMostLength(2),
	"resolution?": dimension.or({ width: dimension, height: dimension, "+": "reject" }),
	"cursor?": "1 <= string <= 96 | null",
	"+": "reject",
});

export class VideoViewTool implements AgentTool<typeof videoViewSchema> {
	readonly name = "video_view";
	readonly approval = "read" as const;
	readonly label = "Video View";
	readonly description = description;
	readonly parameters = videoViewSchema;
	readonly strict = false;
	readonly intent = "omit" as const;

	constructor(private readonly session: ToolSession) {}

	async execute(_id: string, params: typeof videoViewSchema.infer, signal?: AbortSignal): Promise<AgentToolResult> {
		const path = this.session.resolveVideoAttachment?.(params.source_ref);
		if (!path) throw new ToolError("Unknown source_ref. Use a video attached to this conversation or read it first.");
		const content = await executeVideoView(path, params, {
			signal,
			remainingInlineBytes: MAX_VIDEO_INLINE_BYTES - (this.session.getVideoInlineMediaBytes?.() ?? 0),
		});
		if (typeof content === "string") throw new ToolError(content);
		return { content, details: { source_ref: params.source_ref } };
	}
}
