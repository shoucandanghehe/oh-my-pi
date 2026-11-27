import type * as fs from "node:fs";
import type { CompactionEntry, SessionHeader } from "../../../session/session-entries";
import type { VisitEntriesFromFileStreamOptions } from "../../../session/session-loader";
import type { TranscriptEntryLike } from "../../../session/transcript/transcript-entry";

/**
 * Parsed messages, compaction entries and model metadata relevant to a transcript viewer, plus the custom entries holding
 * the last frames of backgrounded calls' jobs (`jobResultOf`).
 */
export type AgentTranscriptEntry =
	| TranscriptEntryLike
	| SessionHeader
	| CompactionEntry
	| { type: "model_change"; model: string }
	| { type: "custom"; customType: string; timestamp: string; data?: unknown };

/** Local filesystem and session parsing capabilities supplied by the host. */
export interface AgentTranscriptSource {
	fs: Pick<typeof fs, "openSync" | "closeSync" | "readSync" | "readFileSync" | "statSync">;
	parseEntries(text: string): AgentTranscriptEntry[];
	visitEntries(
		filePath: string,
		visit: (entry: AgentTranscriptEntry) => void,
		options: VisitEntriesFromFileStreamOptions,
	): Promise<unknown>;
}
