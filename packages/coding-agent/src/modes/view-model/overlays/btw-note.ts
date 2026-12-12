import { joinTextContent } from "@oh-my-pi/pi-ai/utils/text-content";
import type { BtwThread } from "../../../session/btw-manager";
import type { RestoredBtwThread } from "../../../session/btw-thread";
import { projectBtwConversation } from "../../../session/ephemeral-conversation";
import { imageContent } from "../../../session/transcript/transcript-entry";
import type { TspMenuEntry } from "@oh-my-pi/pi-wire";
import type { BtwHistoryRecord, BtwHistoryTurn } from "../../../session/btw-history-model";
import { type BtwInjectState } from "./btw-inject";

/** What a press on a note asks of its controller; also the ids of its menu entries. */
export type BtwNoteAction =
	| "btw-focus"
	| "btw-blur"
	| "btw-expand"
	| "btw-reply"
	| "btw-fold"
	| "btw-copy"
	| "btw-copy-conversation"
	| "btw-inject"
	| "btw-steer"
	| "btw-branch"
	| "btw-stop"
	| "btw-history"
	| "btw-open-thread";

/** The controller behind a note: its menu, its `<inject>` blocks, and what its presses do. */
export interface BtwNoteHost {
	/** In-flight calls for this topic only; absent in history-only views. */
	toolActivity?(record: BtwHistoryRecord): string | undefined;
	/** Right-click (and a phone's long-press) entries for the note's topic as it stands. */
	menu(record: BtwHistoryRecord, folded: boolean): readonly TspMenuEntry[];
	/** How turn `turnIndex`'s `<inject>` block shows apart from its prose; undefined: as plain text. */
	injectState(record: BtwHistoryRecord, turnIndex: number): BtwInjectState | undefined;
	/** Whether the topic's drafted `<inject>` steer can be sent to the main session now. */
	canInject?(record: BtwHistoryRecord): boolean;
	/** Key hint for sending the topic's drafted `<inject>` steer (e.g. `Alt+I`). */
	injectKey?(): string;
	/** Whether "Steer with this" can send the topic's conversation to the main session now. */
	canSteer(record: BtwHistoryRecord): boolean;
	/** Whether the topic can take a follow-up at all; default true. False for a message that never got a turn. */
	canFollowUp?(): boolean;
	/** A click on the note's head, its folded line or its tools, or a chosen menu entry. */
	run(record: BtwHistoryRecord, action: BtwNoteAction): void;
}

/** Render thread history from its selected branch, plus the in-flight reply if there is one. */
export function projectBtwThreadNote(thread: BtwThread | RestoredBtwThread): BtwHistoryRecord | undefined {
	if (thread.mainQuestion === undefined) return undefined;
	const live = "conversation" in thread ? thread : undefined;
	const checkpoint = "conversation" in thread ? projectBtwConversation(thread.conversation.sessionManager) : thread;
	const turns: BtwHistoryTurn[] = checkpoint.turns.map(turn => ({
		question: turn.input,
		images: turn.images,
		answer: turn.replyText,
		status: "complete",
		createdAt: turn.timestamp,
		updatedAt: turn.assistantMessage.timestamp,
	}));
	const request = live?.request;
	const messages = checkpoint.trailingMessages ?? [];
	const input = messages.findLast(message => message.role === "user");
	// /continue and /retry run on the session directly, not through a new prompt.
	const running = thread.phase === "running";
	const streaming =
		running &&
		request !== undefined &&
		(!request.userMessage || request.userMessage.timestamp !== turns.at(-1)?.createdAt);
	if (streaming || input || turns.length === 0 || thread.error !== undefined) {
		const replies = streaming
			? [...request.messages, ...(request.streamMessage ? [request.streamMessage] : [])]
			: messages;
		const last = replies.findLast(message => message.role === "assistant");
		const createdAt =
			(streaming ? (request.userMessage?.timestamp ?? request.timestamp) : input?.timestamp) ?? thread.createdAt;
		turns.push({
			question: streaming
				? request.input
				: !input
					? thread.mainQuestion
					: typeof input.content === "string"
						? input.content
						: joinTextContent(input.content, ""),
			images: streaming ? request.images : input && imageContent(input.content),
			answer: replies
				.filter(message => message.role === "assistant")
				.map(message => joinTextContent(message.content, ""))
				.join(""),
			status: running
				? "running"
				: thread.error !== undefined
					? "error"
					: last?.stopReason === "aborted" || !input
						? "cancelled"
						: "interrupted",
			error: running ? undefined : thread.error,
			createdAt,
			updatedAt: last?.timestamp ?? createdAt,
		});
	}
	const [first, ...followUps] = turns;
	return {
		...first!,
		id: thread.key,
		leafId: thread.anchorLeafId,
		question: thread.mainQuestion,
		title: thread.titleExplicit ? thread.title : undefined,
		followUps,
	};
}
