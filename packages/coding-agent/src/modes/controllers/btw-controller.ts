import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { serializeConversation } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ImageContent, Message } from "@oh-my-pi/pi-ai";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { jsx, type KeyEvent, type PasteEvent, type Signal, signal, untrack } from "@oh-my-pi/pi-tui";
import { decodeStreamedToolArgs, streamingStringKeysForTool } from "@oh-my-pi/pi-tui/chat/tool-args-reveal";
import { replaceTabs } from "../../utils/text-width";
import { type RichTextPart, type TspMenuEntry, toolIntentLabel } from "@oh-my-pi/pi-wire";
import { logger, prompt, Snowflake, toError, withTimeout } from "@oh-my-pi/pi-utils";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";
import btwConversationPrompt from "../../prompts/system/btw-conversation.md" with { type: "text" };
import btwHandoffPrompt from "../../prompts/system/btw-handoff.md" with { type: "text" };
import type { AgentSession } from "../../session/agent-session";
import {
	type BtwHistoryRecord,
	type BtwHistoryTurn,
	BtwHistoryStore,
	formatBtwConversation,
	getBtwCopyText,
	getBtwInject,
	getBtwLatestTurn,
	getBtwRecordInject,
	getBtwTurnKey,
	getBtwTurns,
} from "../../session/btw-history";
import {
	beginBtwTurn,
	btwPromptMessage,
	type BtwTurnCheckpoint,
	type BtwTurnStart,
	patchLatestBtwTurn,
	renderBtwSteerPrompt,
	runEphemeralBtwTurn,
} from "../../session/btw-turn";
import { BTW_INJECT_MESSAGE_TYPE } from "../../session/messages";
import { restoreDetachedDraft } from "../../slash-commands/helpers/draft";
import { BtwAside, type BtwAsideDelivery, type BtwAsideHandBack, showInAsideCard } from "../../ui/transcript/btw-aside";
import { BtwManager, type BtwThread } from "../../session/btw-manager";
import { BtwSessionStore } from "../../session/btw-session-store";
import type { BtwPromotionLifecycle, BtwPromotionRequest } from "../../session/btw-thread";
import { projectBtwMessages } from "../../session/ephemeral-conversation";
import { USER_INTERRUPT_LABEL } from "../../session/messages";
import { parseCompactArgs } from "../../session/compaction";
import {
	type CompactionQueuedMessage,
	queueEntriesForDraft,
	sessionCommandQueue,
} from "../../session/session-command-queue";
import { lookupBuiltinSlashCommand } from "../../slash-commands/builtin-registry";
import { parseSlashCommand } from "../../slash-commands/helpers/parse";
import { TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { copyToClipboard } from "../../utils/clipboard";
import { BtwHistoryPanel, btwHistorySheet } from "../../ui/overlays/panels/btw-history-panel";
import { BtwHistoryModel } from "../../ui/overlays/panels/btw-history-panel-model";
import { btwQuestionText } from "../../ui/overlays/panels/btw-question";
import { BtwPanel, BtwPanelState } from "../../ui/overlays/panels/btw-panel";
import { BtwNote } from "../../ui/overlays/panels/btw-note";
import {
	BtwConversationPane,
	type BtwPaneDraft,
	type BtwQueueEdit,
} from "../../ui/overlays/panels/btw-conversation-pane";
import type { OverlayHandle, TranscriptBlock } from "../../ui/shell";
import { isUserPrompt } from "../../ui/transcript/messages/user-message";
import { actionKey } from "../../ui/keys/hints";
import { canonicalKeyId } from "../../config/keybindings/key-id";
import "../../ui/styles/apps/screen/look";
import { toolCallSummary } from "../view-model/overlays/agent-activity";
import { BTW_INJECT_LABEL, type BtwInjectState } from "../view-model/overlays/btw-inject";
import { type BtwNoteAction, type BtwNoteHost } from "../view-model/overlays/btw-note";
import { sanitizeErrorLine } from "../view-model/chrome/error-block";
import type { AgentViewSession, AgentViewSessionManager } from "../../session/agent-session-handle";
import type { DroppedPrompt, PausedExitParticipant } from "../../session/agent-session-types";
import { cfgBtwInject } from "../settings";
import type { NativeWorkspaceSurface } from "../native-workspace/workspace";
import { conversationPosition } from "../utils/conversation-position";
import { materializeImageChipLinks } from "../utils/ui-helpers";
import { shiftImageMarkers } from "../view-model/prompt/composer-attachments";
import { mergeQueueEntries, parseQueueShorthand, splitQueuedMessages } from "../view-model/prompt/queue-input";
import type { InteractiveModeContext } from "../types";
import { feedback } from "../view-model/chrome/status-notice";

export interface BtwWorkspaceAdapter {
	available?(): boolean;
	open(
		create: (
			close: () => void,
			rows: () => number,
			columns: () => number,
			nativeSupports?: (kind: string) => boolean,
			writeRaw?: (data: string) => void,
		) => NativeWorkspaceSurface,
	): Promise<boolean>;
	close(): void;
	editInTerminal?(run: () => Promise<string | null>): Promise<string | null>;
}

type BtwHost = InteractiveModeContext & {
	handleBtwPromotion?(request: BtwPromotionRequest, lifecycle: BtwPromotionLifecycle): Promise<boolean>;
};

interface DurableWorkspace {
	readonly owner: AgentSession;
	readonly sessionId: string;
	readonly artifactsDir: string | null;
	readonly manager: BtwManager;
	paneClosed?: Promise<void>;
}

interface BtwSubmissionState {
	tail: Promise<void>;
	generation: number;
	pending: number;
}

interface QuickAnswer {
	readonly workspace: DurableWorkspace;
	readonly key: string;
	readonly panel: BtwPanelState;
}

const memoryStores = new WeakMap<object, { sessionId: string; store: BtwSessionStore }>();
const threadSubmissions = new WeakMap<BtwThread, BtwSubmissionState>();

interface BtwRequest extends BtwTurnStart {
	/** The inline panel's state (also drives copy/branch eligibility). */
	panel: BtwPanelState;
	abortController: AbortController;
	question: string;
	images?: ImageContent[];
	leafId: string | null;
	sessionId: string;
	session: AgentViewSession;
	/** Manager of the view that asked; the request outlives focus changes. */
	sessionManager: AgentViewSessionManager;
	store: BtwHistoryStore;
	terminal?: PromiseWithResolvers<BtwTurnCheckpoint | undefined>;
	/** A collab guest sees a replica and must not execute side tools. */
	textOnly: boolean;
	/** At least one checkpoint belongs to this request; later failures must block lifecycle changes. */
	persisted: boolean;
	/** `btw.inject` eligibility when asked, fixed so instruction, highlighted block, and inject key agree. */
	injectEnabled: boolean;
	/** Set when the request completed while active with visible text: what copy and branch act on. */
	completed?: { copyText: string; assistantMessage: AssistantMessage };
	/** The working span this turn answers in (`steeringTarget: aside`): a block it holds steers main as soon as it closes. */
	span?: BtwSpan;
	/** The message a span turn answers: what main or the composer gets if the turn cannot judge it. */
	spanMessage?: BtwSpanMessage;
}

/** A message sent while main works, as the side turn reads it and as the user typed it. */
export interface BtwSpanMessage {
	/** The text the side turn reads (rich text projected for the model). */
	question: string;
	images?: ImageContent[];
	/** The submission as typed: sent to main in its place, or handed back to the composer. */
	draft: { text: string; richText?: readonly RichTextPart[]; imageLinks?: readonly (string | undefined)[] };
	/** Its card in the transcript, once the span took it. */
	aside?: BtwAsideView;
}

/** What a span message's card shows of its turn. */
type BtwAsideTurn = Pick<BtwHistoryTurn, "question" | "answer" | "status" | "error">;

/** A span message's transcript card: what it shows, read live. */
interface BtwAsideView {
	readonly turn: Signal<BtwAsideTurn>;
	readonly delivery: Signal<BtwAsideDelivery | undefined>;
	readonly handBack: Signal<BtwAsideHandBack | undefined>;
	/** Its transcript block once placed; undefined while it is held at the transcript's end. */
	block?: TranscriptBlock;
	/** The transcript's last block when the message was sent (none: an empty transcript): placed right after it. */
	readonly anchor: TranscriptBlock | undefined;
	/** The `btw → main` message its request went to main as, once queued. */
	injected?: AgentMessage;
}

/**
 * The side topic answering what the user sends while main works (`steeringTarget: aside`): one per main run, so
 * later answers follow up on earlier ones. Main never sees it; only the `<inject>` blocks it holds reach main, each
 * as a steer the moment it closes.
 */
interface BtwSpan {
	/** Main's session when the span opened: a session move drops the span. */
	readonly sessionId: string;
	/** The topic, as of its latest settled turn; undefined until the first turn started. */
	record: BtwHistoryRecord | undefined;
	/** A turn of the topic is starting or answering; new messages queue. */
	answering: boolean;
	/** `#start` is in flight: a hand-back waits for it, so the message it carries keeps its place. */
	starting: boolean;
	readonly queue: BtwSpanMessage[];
	/**
	 * The topic's settled turns as they ran (prompt, tool rounds, reply), in order: each later turn reads main's
	 * transcript with these at its tail, then its own prompt.
	 */
	readonly replay: Message[];
	/** Every card the span drew, in send order. */
	readonly asides: BtwAsideView[];
	/** Main's run ended: what the span still holds goes to main, or back to the composer when the run was stopped. */
	ended?: "finished" | "stopped";
}

/** A topic's transcript note (Tern): its signals outlive the block, which a rebuild may drop. */
interface BtwNoteView {
	readonly record: Signal<BtwHistoryRecord>;
	readonly folded: Signal<boolean>;
	/** Bumped when the host's answers (menu, inject states) changed. */
	readonly revision: Signal<number>;
	block: TranscriptBlock | undefined;
}

function assistantMessageWithReplyText(assistantMessage: AssistantMessage, replyText: string): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	let replacedText = false;
	for (const part of assistantMessage.content) {
		if (part.type === "thinking") {
			content.push({
				type: "thinking",
				thinking: part.thinking,
				...(part.summary !== undefined && { summary: part.summary }),
				...(part.narration && { narration: true }),
			});
		} else if (part.type === "text") {
			if (!replacedText) content.push({ type: "text", text: replyText });
			replacedText = true;
		} else if (part.type !== "redactedThinking") content.push(part);
	}
	if (!replacedText) content.push({ type: "text", text: replyText });
	return { ...assistantMessage, content, providerPayload: undefined };
}

function isRunning(record: BtwHistoryRecord): boolean {
	return getBtwLatestTurn(record).status === "running";
}

/** The answer as the panel shows and copies it; empty until there is visible text. */
function visibleAnswer(panel: BtwPanelState): string {
	return replaceTabs(panel.answer.peek()).trim();
}

/** A completed answer with visible text: it can be copied or branched. */
function isCopyable(panel: BtwPanelState): boolean {
	return panel.status.peek() === "complete" && visibleAnswer(panel).length > 0;
}

export class BtwController {
	#activeRequest: BtwRequest | undefined;
	#branchInFlight = false;
	#copyInFlight = false;
	#visible = false;
	#starting = false;
	#transitionCount = 0;
	#generation = 0;
	#store: BtwHistoryStore | undefined;
	#storePromise: Promise<BtwHistoryStore> | undefined;
	/** {@link #viewStoreKey} of the view whose store is open (or opening). */
	#storeKey: string | undefined;
	#historyPanel: BtwHistoryModel | undefined;
	#historyOverlay: OverlayHandle | undefined;
	/** Tern's transcript notes of the store's topics on the shown branch, by topic id. */
	#notes = new Map<string, BtwNoteView>();
	/** The topic whose note the composer talks to (Tern): drafts become its follow-ups (reactive: the composer follows). */
	readonly #focus = signal<string | undefined>(undefined);
	readonly #noteHost: BtwNoteHost = {
		menu: (record, folded) => this.#noteMenu(record, folded),
		injectState: (record, turnIndex) => this.#noteInjectState(record, turnIndex),
		run: (record, action) => this.#runNoteAction(record, action),
	};
	readonly #writes = new Set<Promise<boolean>>();
	readonly #failedWrites = new Map<BtwRequest, Error>();
	/**
	 * Inject state per answer turn (`getBtwTurnKey`): only turns answered in this process with the
	 * instruction and a closed block, so older history never sends. Entries outlive session changes.
	 */
	readonly #injects = new Map<string, "ready" | "sending" | "sent">();
	/**
	 * Sends awaiting dispatch, by text (the session reports drops by text alone): a dropped prompt
	 * comes back here instead of the editor. An idle send keeps its entry until its turn settles.
	 */
	readonly #droppedSends = new Map<string, (prompt: DroppedPrompt) => void>();
	/** "Steer with this" per latest turn (`getBtwTurnKey`): absent until sent, so a new follow-up may steer again. */
	readonly #steers = new Map<string, "sending" | "sent">();
	/** Sends waiting for startup-deferred extensions, by key: `dispose()` runs each one's cancel. */
	readonly #awaitingExtensions = new Map<string, () => void>();
	/** The span of main's current run; undefined until a message is sent while it works. */
	#span: BtwSpan | undefined;
	/** Topics drawn as transcript cards (span topics): never also drawn as notes. */
	readonly #asideTopics = new Map<string, BtwAsideView[]>();
	/** The latest span message's card, held at the transcript's end (`btwAside`) until main yields or a newer one comes. */
	#heldAside: BtwAsideView | undefined;
	/** Placed cards' blocks: a card placed at the same spot later goes after them, keeping send order. */
	readonly #asideBlocks = new WeakSet<TranscriptBlock>();

	#durable: DurableWorkspace | undefined;
	#openingDurable: Promise<DurableWorkspace> | undefined;
	#pane: BtwConversationPane | undefined;
	#quick: QuickAnswer | undefined;
	readonly #durableRevision = signal(0);
	readonly #pausedExit: PausedExitParticipant = {
		label: "BTW",
		prepareForPausedExit: () => {
			this.#pane?.saveDraft();
			this.#durable?.manager.prepareForPausedExit();
		},
		continuePaused: async () => (await this.#durableWorkspace()).manager.continuePaused(),
	};
	constructor(
		private readonly ctx: BtwHost,
		private readonly workspace?: BtwWorkspaceAdapter,
	) {
		this.#notes = new BtwTranscriptNotes(ctx, {
			menu: (record, folded) => this.#noteMenu(record, folded),
			injectState: (record, turnIndex) => this.#noteInjectState(record, turnIndex),
			canSteer: record => this.#canSteer(record),
			run: (record, action) => this.#runNoteAction(record, action),
		});
		this.#threadNotes = new BtwTranscriptNotes(
			ctx,
			{
				toolActivity: record => {
					const thread = this.#durable?.manager.thread(record.id);
					if (!thread?.request || cfgDisplayToolActivity.get(this.ctx.settings) === "hidden") return;
					return this.#toolActivity(thread, true);
				},
				menu: (record, folded) => this.#threadNoteMenu(record, folded),
				injectState: () => undefined,
				// Independent threads deliver context through their own handoff flow.
				canSteer: () => false,
				run: (record, action) => void this.#runThreadNoteAction(record, action),
			},
			false,
		);
	}

	getPausedExitParticipants(): readonly PausedExitParticipant[] {
		return this.workspace ? [this.#pausedExit] : [];
	}

	readonly #showImages = () => this.ctx.assistantImagesVisible;

	/** /btw asks about the transcript on screen: the focused agent's session, else main. */
	get #sessionManager(): AgentViewSessionManager {
		return this.ctx.focusedAgentId ? this.ctx.viewSession.sessionManager : this.ctx.sessionManager;
	}

	/** Focused agents share main's artifacts directory; scope their history by session id. */
	get #historyScope(): string | undefined {
		return this.ctx.focusedAgentId ? this.#sessionManager.getSessionId() : undefined;
	}

	#viewStoreKey(): string {
		const manager = this.#sessionManager;
		return JSON.stringify([manager.getSessionId(), manager.getArtifactsDir() ?? null, this.#historyScope ?? null]);
	}

	/** Shows a dim status; returns `false` so refusals read `return this.#hint(…)`. */
	#hint(message: string): false {
		this.ctx.showStatus(message, { dim: true });
		return false;
	}

	/** Shows a sanitized error; returns `false` for failed actions. */
	#error(error: unknown): false {
		this.ctx.showError(sanitizeErrorLine(error));
		return false;
	}

	#busy(): boolean {
		return this.#starting || this.#branchInFlight || this.#transitionCount > 0;
	}

	#answering(): boolean {
		return this.#activeRequest !== undefined && isRunning(this.#activeRequest.record);
	}

	/** Whether /btw owns Escape: the inline panel, or a note the composer talks to. */
	hasActiveRequest(): boolean {
		return this.#quick !== undefined || this.#visible || this.#focus() !== undefined;
	}

	/** Whether the composer talks to a note: its drafts go to {@link submitFollowUp}. */
	isFocused(): boolean {
		return this.#focus() !== undefined;
	}

	/** Sends a composer draft to the focused note's topic; false when no follow-up started. */
	submitFollowUp(question: string, images?: ImageContent[]): Promise<boolean> {
		const id = this.#focus.peek();
		return id === undefined ? Promise.resolve(false) : this.startFollowUp(id, question, undefined, images);
	}

	canBranch(): boolean {
		if (this.#quick) return isCopyable(this.#quick.panel) && this.#canPromote(this.#quick.workspace, this.#quick.key);
		return this.#branchUnavailableReason() === undefined;
	}

	/** The answer lives in the inline panel, or in Tern's open history sheet. */
	#answerShown(): boolean {
		return this.#visible || (this.ctx.shell.native() && this.#historyOverlay !== undefined);
	}

	/** Whether plain `b` is currently reserved for a completed or pending branch action. */
	handlesBranchKey(): boolean {
		if (this.#quick) return this.canBranch();
		if (this.#branchInFlight) return true;
		const request = this.#activeRequest;
		if (!this.#answerShown() || !request || !isCopyable(request.panel)) return false;
		// Branch promotion rewrites the main session; focused-subagent answers stay side-only.
		return request.session === this.ctx.session && !this.ctx.focusedAgentId && request.completed !== undefined;
	}

	#branchUnavailableReason(): string | undefined {
		if (this.#branchInFlight) return "a branch is already in progress";
		if ([...this.#injects.values(), ...this.#steers.values()].includes("sending"))
			return "a /btw prompt is still sending";
		if (this.#transitionCount > 0) return "a session operation is in progress";
		const request = this.#activeRequest;
		const shown = this.#answerShown() || (request !== undefined && this.#notes.has(request.record.id));
		if (!shown || !request || !isCopyable(request.panel)) return "the answer is not ready";
		if (request.session !== this.ctx.session || this.ctx.focusedAgentId)
			return "only main-session answers can be branched";
		// Inline branch promotion carries one pair; do not drop earlier side turns.
		if (request.history?.length) return "multi-turn side conversations remain in BTW history";
		if (!request.completed) return "the answer is unavailable";
		if (!request.leafId) return "the session has no branch point";
		if (
			request.sessionId !== this.ctx.sessionManager.getSessionId() ||
			request.leafId !== this.ctx.sessionManager.getLeafId()
		)
			return "the session changed since /btw started";
		if (this.ctx.session.isStreaming) return "a turn is still running";
		return undefined;
	}

	canCopy(): boolean {
		if (this.#quick) return !this.#copyInFlight && isCopyable(this.#quick.panel);
		const request = this.#activeRequest;
		return this.#visible && !this.#copyInFlight && request?.completed !== undefined && isCopyable(request.panel);
	}

	async #copyAnswer(
		answer: string,
		source?: { historyRecordId?: string; quick?: QuickAnswer; what?: "answer" | "conversation" },
	): Promise<boolean> {
		if (this.#copyInFlight || !answer.trim()) return false;
		this.#copyInFlight = true;
		// Clipboard writes settle asynchronously; the user may close this panel or
		// start another /btw before they do. Confirm only the still-active surface.
		const { historyRecordId, quick, what = "answer" } = source ?? {};
		const inlineRequest = source ? undefined : this.#activeRequest;
		try {
			await copyToClipboard(replaceTabs(answer).trim());
			this.ctx.showStatus(`Copied /btw ${what} to clipboard`, feedback.receipt);
			if (historyRecordId !== undefined) this.#historyPanel?.markCopied(historyRecordId, answer);
			else if (quick && this.#quick === quick) quick.panel.markCopied();
			else if (inlineRequest && this.#visible && this.#activeRequest === inlineRequest)
				inlineRequest.panel.markCopied();
		} catch (error) {
			this.#error(error);
		} finally {
			this.#copyInFlight = false;
		}
		return true;
	}

	async handleCopy(): Promise<boolean> {
		const quick = this.#quick;
		if (quick?.panel) return this.canCopy() && this.#copyAnswer(visibleAnswer(quick.panel), { quick });
		const completed = this.#activeRequest?.completed;
		if (!completed || !this.canCopy()) return false;
		return this.#copyAnswer(completed.copyText);
	}

	async handleBranch(): Promise<boolean> {
		const quick = this.#quick;
		if (quick) return this.#promote(quick.workspace, quick.key);
		const unavailableReason = this.#branchUnavailableReason();
		if (unavailableReason) return this.#hint(`/btw branch unavailable: ${unavailableReason}`);
		const request = this.#activeRequest;
		const completed = request?.completed;
		const leafId = request?.leafId;
		if (!request || !completed || !leafId) return false;
		this.#branchInFlight = true;
		request.panel.markBranching();
		try {
			await this.flush();
			const { question, sessionId, images } = request;
			await this.ctx.handleBtwBranch(question, completed.assistantMessage, leafId, sessionId, images);
			return true;
		} catch (error) {
			return this.#error(`Cannot branch /btw: ${toError(error).message}`);
		} finally {
			this.#branchInFlight = false;
			if (this.#activeRequest === request) request.panel.markComplete();
		}
	}

	handleEscape(): boolean {
		if (this.#branchInFlight) {
			this.#hint("/btw branch is in progress");
			return true;
		}
		if (this.#quick) {
			this.#dismissQuick(true);
			return true;
		}
		if (this.#focus.peek() !== undefined) {
			this.#focus.set(undefined);
			return true;
		}
		if (!this.#visible) return false;
		if (!this.handleCancel()) this.#hideInline();
		return true;
	}

	canFollowUp(): boolean {
		const request = this.#activeRequest;
		return (
			this.#visible &&
			!this.#busy() &&
			request !== undefined &&
			this.#isActiveRequest(request) &&
			// Follow-ups reopen the request's own history; leaving its view parks them.
			request.sessionId === this.#sessionManager.getSessionId() &&
			getBtwLatestTurn(request.record).status === "complete"
		);
	}

	handleFollowUp(): boolean {
		const request = this.#activeRequest;
		if (!request || !this.canFollowUp()) return false;
		return this.#showHistory(request.store).openFollowUp(request.record.id);
	}

	canInject(): boolean {
		const request = this.#activeRequest;
		return this.#visible && request !== undefined && this.#isActiveRequest(request) && this.#canSend(request.record);
	}

	handleInject(): boolean {
		const request = this.#activeRequest;
		if (!request || !this.canInject()) return false;
		void this.#inject(request.record);
		return true;
	}

	/**
	 * Whether answers asked now may steer the main session (`btw.inject` on, main session in view, not
	 * a collab guest). Read once per surface so it gates instruction, block, and inject key alike.
	 */
	#injectEnabled(): boolean {
		return cfgBtwInject.get(this.ctx.settings) && !this.ctx.focusedAgentId && !this.ctx.collabGuest;
	}

	/** The topic's latest answer is ready to send, and no branch or session move would race the new main-session turn. */
	#canSend(record: BtwHistoryRecord): boolean {
		return !this.#busy() && this.#injects.get(getBtwTurnKey(record)) === "ready";
	}

	/** How a turn's `<inject>` block shows in history: sent, pending on the latest turn, or plain text. */
	#injectState(record: BtwHistoryRecord, turnIndex: number): BtwInjectState | undefined {
		const state = this.#injects.get(getBtwTurnKey(record, turnIndex));
		if (state === "sent") return "sent";
		return state && turnIndex === getBtwTurns(record).length - 1 ? "pending" : undefined;
	}

	/** Inject states of `record`'s turns changed: the panel, history and note show them again. */
	#injectsChanged(record: BtwHistoryRecord): void {
		const request = this.#activeRequest;
		if (request?.record.id === record.id)
			request.panel.setInjected(this.#injects.get(getBtwTurnKey(request.record)) === "sent");
		this.#refreshHistory();
		const note = this.#notes.get(record.id);
		if (note) note.revision.set(note.revision.peek() + 1);
	}

	/**
	 * Answers a message sent while main works (`steeringTarget: aside`) in the run's side topic: opened by the first
	 * message, followed up by later ones, which wait while it answers. False when no turn started and nothing
	 * queued behind it (a /btw question of its own runs, or another view holds the controller): the caller steers
	 * the message instead.
	 */
	async askWhileWorking(message: BtwSpanMessage): Promise<boolean> {
		if (!message.question.trim() || this.ctx.focusedAgentId || this.ctx.collabGuest) return false;
		const sessionId = this.ctx.sessionManager.getSessionId();
		if (this.#span?.sessionId !== sessionId) {
			// A card held for another session's run does not carry into this one.
			if (this.#span && this.#heldAside) this.#dropAside(this.#heldAside);
			this.#span = {
				sessionId,
				record: undefined,
				answering: false,
				starting: false,
				queue: [],
				replay: [],
				asides: [],
			};
		}
		const span = this.#span;
		message.aside = this.#presentAside(message);
		span.asides.push(message.aside);
		if (span.answering) {
			span.queue.push(message);
			return true;
		}
		if (await this.#askInSpan(span, message)) return true;
		if (span.queue.length === 0) {
			// The caller steers it: the message shows as the agent's own steer, not as a card.
			this.#dropAside(message.aside);
			message.aside = undefined;
			return false;
		}
		// Messages queued while this one tried to start follow it to main, in order.
		void this.#sendAllToMain([message, ...span.queue.splice(0)]);
		return true;
	}

	/**
	 * Main's run ended. Finished: nothing is left to protect it from, so a turn still answering without having sent
	 * a block is cancelled and its message sent to main, then every queued message, in order. Stopped (the user
	 * interrupted it): those messages go back to the composer instead, like queued steers. A turn whose block
	 * already went keeps answering. The next run's messages open a new topic.
	 */
	endWorkingSpan(outcome: "finished" | "stopped"): void {
		const span = this.#span;
		if (!span) return;
		this.#span = undefined;
		this.#closeSpan(span, outcome);
	}

	/**
	 * Ends `span`: hands back what it has not judged, stops a turn still answering (its request, if any, already
	 * went), marks a request main never took in (withdrawn by a stop) as back in the editor, and places its held
	 * card: where its message was sent, or nowhere when main has moved to another session.
	 */
	#closeSpan(span: BtwSpan, outcome: "finished" | "stopped"): void {
		span.ended = outcome;
		this.#handBack(span);
		const request = this.#activeRequest;
		if (request?.span === span && isRunning(request.record)) this.handleCancel();
		if (outcome === "stopped") {
			const taken = this.ctx.session.messages;
			for (const view of span.asides) {
				if (!view.injected || taken.includes(view.injected)) continue;
				view.delivery.set("failed");
				view.handBack.set("editor");
			}
		}
		if (span.sessionId === this.ctx.sessionManager.getSessionId()) this.#placeHeldAside();
		else if (this.#heldAside) this.#dropAside(this.#heldAside);
	}

	/** Main started a run: a span left by a run that ended without `agent_end` (a transition) is handed back as stopped. */
	beginWorkingRun(): void {
		this.endWorkingSpan("stopped");
	}

	#handBack(span: BtwSpan): void {
		// `#askInSpan` hands back once `#start` settles, so the message it carries stays first.
		if (span.starting || !span.ended) return;
		const pending: BtwSpanMessage[] = [];
		const request = this.#activeRequest;
		if (
			request?.span === span &&
			request.spanMessage &&
			isRunning(request.record) &&
			!this.#injects.has(getBtwTurnKey(request.record))
		) {
			pending.push(request.spanMessage);
			this.handleCancel();
		}
		pending.push(...span.queue.splice(0));
		if (pending.length === 0) return;
		for (const message of pending) {
			message.aside?.handBack.set(span.ended === "stopped" ? "editor" : "agent");
			// A queued message never got a turn: its card stops waiting.
			const aside = message.aside;
			if (aside && aside.turn.peek().status === "running")
				aside.turn.set({ ...aside.turn.peek(), status: "cancelled" });
		}
		const what = pending.length === 1 ? "your message" : `your ${pending.length} messages`;
		if (span.ended === "stopped") {
			// Restored last-first: each goes in front of the draft, so the first sent ends up first.
			for (const message of pending.toReversed()) this.#restoreDraft(message);
			this.ctx.showStatus(`The agent stopped: ${what} went back to the editor`, feedback.hint);
			return;
		}
		this.ctx.showStatus(`The agent finished: sent it ${what}`, feedback.receipt);
		void this.#sendAllToMain(pending);
	}

	/**
	 * Draws a span message's card held at the transcript's end, under main's live output; the card it replaces
	 * there is placed in the transcript first.
	 */
	#presentAside(message: BtwSpanMessage): BtwAsideView {
		const view: BtwAsideView = {
			turn: signal<BtwAsideTurn>({ question: message.question, answer: "", status: "running" }),
			delivery: signal<BtwAsideDelivery | undefined>(undefined),
			handBack: signal<BtwAsideHandBack | undefined>(undefined),
			anchor: untrack(this.ctx.shell.transcript.blocks).at(-1),
		};
		this.#placeHeldAside();
		this.#heldAside = view;
		this.ctx.shell.dock.slot("btwAside").set(() => BtwAside(view));
		return view;
	}

	/**
	 * Moves the held card into the transcript where its message was sent: right after the block that was last then,
	 * after any card placed there before it. Without that block (removed by a rebuild), at the end. It stays there,
	 * still updating while its answer streams.
	 */
	#placeHeldAside(): void {
		const view = this.#heldAside;
		if (!view) return;
		this.#heldAside = undefined;
		this.ctx.shell.dock.slot("btwAside").clear();
		const blocks = untrack(this.ctx.shell.transcript.blocks);
		let at = view.anchor ? blocks.indexOf(view.anchor) + 1 : 0;
		let before: TranscriptBlock | undefined;
		if (at > 0 || !view.anchor) {
			while (at < blocks.length && this.#asideBlocks.has(blocks[at]!)) at++;
			before = blocks[at];
		}
		view.block = this.ctx.present(() => BtwAside(view), { live: true, ...(before ? { before } : {}) });
		this.#asideBlocks.add(view.block);
	}

	/** Whether `view` is on screen: held at the transcript's end, or placed in a block the transcript still shows. */
	#cardShown(view: BtwAsideView, shown?: ReadonlySet<TranscriptBlock>): boolean {
		if (view === this.#heldAside) return true;
		if (!view.block) return false;
		return shown ? shown.has(view.block) : untrack(this.ctx.shell.transcript.blocks).includes(view.block);
	}

	/** Takes a card away, held or placed. */
	#dropAside(view: BtwAsideView): void {
		if (view === this.#heldAside) {
			this.#heldAside = undefined;
			this.ctx.shell.dock.slot("btwAside").clear();
		} else if (view.block) this.ctx.shell.transcript.remove(view.block);
	}

	/** Puts a message back in front of the composer's draft, with its images. */
	#restoreDraft(message: BtwSpanMessage): void {
		const { draft } = message;
		restoreDetachedDraft(this.ctx.composer, draft.richText ?? draft.text, message.images, draft.imageLinks);
	}

	/** Sends messages to main as the user's own, each once the one before was admitted, so they keep their order. */
	async #sendAllToMain(messages: readonly BtwSpanMessage[]): Promise<void> {
		for (const message of messages) await this.#sendVerbatim(message);
	}

	/** Starts a span turn for `message`; true once it is the span's to answer (or hand back), false when no turn started. */
	async #askInSpan(span: BtwSpan, message: BtwSpanMessage): Promise<boolean> {
		span.answering = true;
		span.starting = true;
		let started = false;
		try {
			started = await this.#start(message.question, span.record?.id, undefined, message.images, undefined, {
				span,
				message,
			});
		} finally {
			span.starting = false;
			if (!started) span.answering = false;
		}
		if (!span.ended) return started;
		// Main's run ended while the turn was starting: hand back now, this message first.
		if (!started) span.queue.unshift(message);
		this.#handBack(span);
		return true;
	}

	/**
	 * A span turn settled. A turn that failed before its block closed sends the user's message as is, so a
	 * request never vanishes with the side turn; then the next queued message gets its turn.
	 */
	#spanTurnSettled(request: BtwRequest, span: BtwSpan): void {
		span.record = request.record;
		span.answering = false;
		if (
			request.spanMessage &&
			getBtwLatestTurn(request.record).status === "error" &&
			!this.#injects.has(getBtwTurnKey(request.record))
		) {
			request.spanMessage.aside?.handBack.set("agent");
			void this.#sendVerbatim(request.spanMessage);
		}
		void this.#pumpSpan(span);
	}

	/** Answers the span's queued messages one at a time; one no turn takes goes to main as is. */
	async #pumpSpan(span: BtwSpan): Promise<void> {
		while (!span.answering && !span.ended) {
			// Main moved to another session: the span's messages go nowhere.
			if (span.sessionId !== this.ctx.sessionManager.getSessionId()) return;
			const next = span.queue.shift();
			if (!next) return;
			if (await this.#askInSpan(span, next)) return;
			next.aside?.handBack.set("agent");
			if (next.aside) next.aside.turn.set({ ...next.aside.turn.peek(), status: "cancelled" });
			await this.#sendVerbatim(next);
		}
	}

	/**
	 * Sends the user's own message to main: a steer while it runs, a new turn when idle. Resolves once it was
	 * admitted or refused, not when a turn it started ends; a refused one goes back to the composer.
	 */
	async #sendVerbatim(message: BtwSpanMessage): Promise<void> {
		const settled = Promise.withResolvers<void>();
		void this.#sendToMain(
			message.draft.text,
			`verbatim:${Snowflake.next()}`,
			(sent, reason) => {
				if (!sent) {
					message.aside?.handBack.set("editor");
					this.#restoreDraft(message);
					this.#hint(`Message not sent${reason ? `: ${reason}` : ""} · back in the editor`);
				}
				settled.resolve();
			},
			() => {
				this.#restoreDraft(message);
				settled.resolve();
			},
			{ images: message.images, richText: message.draft.richText },
		);
		await settled.promise;
	}

	/** Steers main with the block a span turn holds, as soon as it closes; a failed send stays ready for the inject key. */
	async #steerHeld(request: BtwRequest, key: string, text: string): Promise<void> {
		const aside = request.spanMessage?.aside;
		this.#injects.set(key, "sending");
		aside?.delivery.set("sending");
		this.#injectsChanged(request.record);
		await this.#sendToMain(
			text,
			`held:${key}`,
			(sent, reason) => {
				this.#injects.set(key, sent ? "sent" : "ready");
				aside?.delivery.set(sent ? "sent" : "failed");
				this.#injectsChanged(request.record);
				if (!sent) this.#error(`Aside could not steer the agent: ${reason ?? "dropped"}`);
			},
			() => {
				this.#injects.set(key, "ready");
				aside?.delivery.set("failed");
			},
			undefined,
			// The question's images reach main with the request they belong to.
			{ images: request.images, aside },
		);
	}

	/** Takes back a dropped prompt that was a /btw send in flight, so it can be retried; returns whether it was. */
	reclaimDroppedPrompt(prompt: DroppedPrompt): boolean {
		const reclaim = this.#droppedSends.get(prompt.text);
		if (!reclaim) return false;
		this.#droppedSends.delete(prompt.text);
		reclaim(prompt);
		return true;
	}

	/**
	 * Steers the main session with the topic's prompt. A send dropped or refused turns back to ready
	 * (the inject key retries it).
	 */
	async #inject(record: BtwHistoryRecord): Promise<void> {
		const text = getBtwRecordInject(record);
		if (!text) return;
		const key = getBtwTurnKey(record);
		const settle = (sent: boolean, reason?: string): void => {
			this.#injects.set(key, sent ? "sent" : "ready");
			// Only the turn that was sent: a follow-up may have taken the panel while the send waited.
			const request = this.#activeRequest;
			if (request && getBtwTurnKey(request.record) === key) request.panel.setInjected(sent);
			this.#refreshHistory();
			const note = this.#notes.get(record.id);
			if (note) note.revision.set(note.revision.peek() + 1);
			if (sent) return;
			if (reason) {
				this.#error(`Cannot inject /btw prompt: ${reason}`);
				return;
			}
			const retry = actionKey("app.btw.inject", this.ctx.keybindings);
			this.#hint(retry ? `/btw prompt not sent · ${retry} to retry` : "/btw prompt not sent");
		};
		this.#injects.set(key, "sending");
		await this.#sendToMain(text, key, settle, () => this.#injects.set(key, "ready"));
	}

	/** Whether "Steer with this" may send the topic's conversation now: answered, settled, its latest turn not sent yet. */
	#canSteer(record: BtwHistoryRecord): boolean {
		return (
			!this.#busy() &&
			!this.ctx.focusedAgentId &&
			!this.ctx.collabGuest &&
			!isRunning(record) &&
			!this.#steers.has(getBtwTurnKey(record)) &&
			this.#conversation(record) !== undefined
		);
	}

	/** The topic's questions and answers as its note shows them. */
	#conversation(record: BtwHistoryRecord): string | undefined {
		return formatBtwConversation(record, (turn, index) =>
			index === 0 && record.title ? record.title : btwQuestionText(turn),
		);
	}

	/** Steers the main session with the topic's whole conversation, once per latest turn; a failed send may be retried. */
	async #steer(record: BtwHistoryRecord): Promise<void> {
		const conversation = this.#conversation(record);
		if (!conversation) return;
		const key = getBtwTurnKey(record);
		this.#steers.set(key, "sending");
		this.#notes.refresh(record.id);
		await this.#sendToMain(
			renderBtwSteerPrompt(conversation),
			`steer:${key}`,
			(sent, reason) => {
				if (sent) this.#steers.set(key, "sent");
				else this.#steers.delete(key);
				this.#notes.refresh(record.id);
				if (sent) this.ctx.showStatus("Steered the main chat with the /btw conversation", feedback.receipt);
				else if (reason) this.#error(`Cannot steer with /btw: ${reason}`);
				else this.#hint("/btw conversation not sent");
			},
			() => this.#steers.delete(key),
		);
	}

	/**
	 * Steers the main session with `text` (a new turn when idle). Text a side answer wrote goes as a
	 * `btw → main` message (`BTW_INJECT_MESSAGE_TYPE`), never run as a command; the user's own submission
	 * goes as their prompt, templates unexpanded. `settle` hears once whether it went: true once admitted; false when
	 * dropped or refused before reaching the transcript or steer queue, with the reason when there is one.
	 * A later failure stays sent so it is never sent twice. While deferred extensions load, the send
	 * waits under `key`, and `dispose()` runs `cancel` for it instead.
	 */
	async #sendToMain(
		text: string,
		key: string,
		settle: (sent: boolean, reason?: string) => void,
		cancel: () => void,
		/** The user's own submission (a verbatim send): its images and rich text go with it. */
		submission?: { images?: ImageContent[]; richText?: readonly RichTextPart[] },
		/**
		 * A `btw → main` request's images (its question's), and the aside card already showing it: while that card
		 * is on screen, main's transcript draws no `btw → main` block for it (one after a rebuild drops the card).
		 */
		inject?: { images?: ImageContent[]; aside?: BtwAsideView },
	): Promise<void> {
		const session = this.ctx.session;
		if (session.hasPendingDeferredExtensions) {
			// `prompt()` would wait for deferred extensions before its own session-switch checks, so a
			// `/new` meanwhile could land this prompt in the new session. Wait here instead: `dispose()`
			// cancels the wait (bumping the generation), and a session move in progress drops the send.
			const generation = this.#generation;
			const sessionId = this.ctx.sessionManager.getSessionId();
			this.#awaitingExtensions.set(key, cancel);
			let failure: string | undefined;
			try {
				await session.loadDeferredExtensions();
			} catch (error) {
				failure = toError(error).message;
			}
			if (generation !== this.#generation) return;
			this.#awaitingExtensions.delete(key);
			if (
				failure !== undefined ||
				this.#transitionCount > 0 ||
				sessionId !== this.ctx.sessionManager.getSessionId()
			) {
				settle(false, failure);
				return;
			}
		}
		let admitted = false;
		let queued = false;
		let reclaimed = false;
		const lastUserMessage = () =>
			session.messages.findLast(
				message =>
					message.role === "user" || (message.role === "custom" && message.customType === BTW_INJECT_MESSAGE_TYPE),
			);
		const userBefore = lastUserMessage();
		const reclaim = (prompt: DroppedPrompt): void => {
			reclaimed = true;
			settle(false, prompt.reason);
		};
		this.#droppedSends.set(text, reclaim);
		const delivery = {
			streamingBehavior: "steer" as const,
			throwOnDrop: true,
			onPromptQueued: (messages: readonly AgentMessage[]) => {
				queued = true;
				const aside = inject?.aside;
				const message = messages.at(-1);
				if (!aside || !message) return;
				aside.injected = message;
				showInAsideCard(message, () => this.#cardShown(aside));
			},
			onPromptAdmitted: () => {
				admitted = true;
				settle(true);
			},
		};
		try {
			if (submission) {
				await session.prompt(text, {
					...delivery,
					expandPromptTemplates: false,
					images: submission.images,
					richText: submission.richText,
				});
			} else {
				const images = inject?.images;
				await session.promptCustomMessage(
					{
						customType: BTW_INJECT_MESSAGE_TYPE,
						content: images?.length ? [{ type: "text", text }, ...images] : text,
						display: true,
						attribution: "user",
					},
					{ ...delivery, queueChipText: text },
				);
			}
			// A drop while queueing resolves without admission: nothing was sent.
			if (!admitted && !reclaimed) settle(false);
		} catch (error) {
			if (reclaimed) return;
			const message = toError(error).message;
			// Already in the steer queue or the transcript: it was sent, so keep the mark.
			if (queued || lastUserMessage() !== userBefore) this.#error(message);
			else settle(false, message);
		} finally {
			if (this.#droppedSends.get(text) === reclaim) this.#droppedSends.delete(text);
		}
	}

	handleCancel(): boolean {
		const quick = this.#quick;
		if (quick?.workspace.manager.thread(quick.key)?.phase === "running") {
			void quick.workspace.manager.abort(quick.key).catch(error => this.ctx.showError(sanitizeErrorLine(error)));
			return true;
		}
		return this.#cancelLegacyRequest();
	}

	#cancelLegacyRequest(): boolean {
		const request = this.#activeRequest;
		if (!request || !isRunning(request.record)) return false;
		this.#updateRequest(request, { status: "cancelled", updatedAt: Date.now() });
		request.abortController.abort();
		this.ctx.terminalActivity.release(request);
		request.panel.markAborted();
		this.#persist(request);
		this.#publish(request);
		return true;
	}

	#invalidateRequests(): void {
		this.#generation++;
		for (const cancel of this.#awaitingExtensions.values()) cancel();
		this.#awaitingExtensions.clear();
	}

	#resetLegacyView(): void {
		this.#historyOverlay?.close();
		if (!this.#quick) this.#hideInline();
		this.#focus.set(undefined);
		this.#notes.clear();
		this.#activeRequest?.panel.close();
		this.#activeRequest = undefined;
		this.#store = undefined;
		this.#storePromise = undefined;
		this.#storeKey = undefined;
	}

	async dispose(): Promise<void> {
		this.#invalidateRequests();
		this.#transitionCount++;
		try {
			// Main moved to another session mid-run (no `agent_end`): its span goes back to the composer, its held
			// card goes away. The first history open disposes too, within the same session: the span stays.
			const span = this.#span;
			if (span && span.sessionId !== this.ctx.sessionManager.getSessionId()) {
				this.#span = undefined;
				this.#closeSpan(span, "stopped");
			}
			await this.#openingDurable?.catch(() => undefined);
			this.handleCancel();
			// A timeout must stop the caller before it moves/deletes the old path.
			// Keep the current view/store available until outstanding writes settle.
			await this.flush();
			await this.#disposeDurable();
			this.#resetLegacyView();
		} finally {
			this.#transitionCount--;
		}
	}

	async flush(timeoutMs = 10_000): Promise<void> {
		const workspace = this.#durable;
		const saveDurable = async () => {
			await workspace?.paneClosed;
			await workspace?.manager.flushEvents();
		};
		await withTimeout(
			Promise.all([this.#drainWrites(), saveDurable()]).then(() => undefined),
			timeoutMs,
			"BTW history is still being saved. The session operation was stopped; retry when storage responds.",
		);
	}

	async #drainWrites(): Promise<void> {
		// Retrying a session operation retries already-failed snapshots without
		// rebasing their disk revisions. Newly failing writes still reject below.
		for (const request of Array.from(this.#failedWrites.keys())) await this.#persist(request, true);
		while (this.#writes.size > 0) await Promise.all(this.#writes);
		const failure = this.#failedWrites.values().next().value;
		if (!failure) return;
		throw new Error(
			sanitizeErrorLine(
				`BTW history could not be saved: ${sanitizeErrorLine(failure)}. The session operation was stopped; retry after fixing storage. Unsaved answers remain in /btw.`,
				TRUNCATE_LENGTHS.RECAP,
			),
			{ cause: failure },
		);
	}

	async withSessionMove(operation: () => Promise<boolean>): Promise<boolean> {
		// An aside has no panel to cancel it from: the move stops it and hands its message back (see `dispose`).
		if (
			this.#busy() ||
			(this.#answering() && !this.#activeRequest?.span) ||
			(this.#durable && this.#hasDurableWork(this.#durable))
		)
			return this.#hint("Wait for the current /btw answer to finish or cancel it before moving.");
		this.#transitionCount++;
		try {
			await this.flush();
			const moved = await operation();
			if (moved) await this.dispose();
			return moved;
		} catch (error) {
			return this.#error(error);
		} finally {
			this.#transitionCount--;
		}
	}

	async #loadHistory(): Promise<BtwHistoryStore> {
		const key = this.#viewStoreKey();
		const artifactsDir = this.#sessionManager.getArtifactsDir() ?? undefined;
		const scope = this.#historyScope;
		if (this.#storeKey !== key) {
			this.#invalidateRequests();
			this.#cancelLegacyRequest();
			await this.flush();
			this.#resetLegacyView();
			if (this.#viewStoreKey() !== key) throw new Error("The session changed while opening BTW history.");
			this.#storeKey = key;
		}
		this.#storePromise ??= BtwHistoryStore.open(artifactsDir, scope);
		const pending = this.#storePromise;
		try {
			const store = await pending;
			if (this.#storePromise === pending) this.#store = store;
			return store;
		} catch (error) {
			if (this.#storePromise === pending) this.#storePromise = undefined;
			throw error;
		}
	}

	/**
	 * Ask a side question; resolves `false` when no question started and no history opened.
	 * `title` heads the topic instead of the question, e.g. `/sitrep` rather than its expanded template.
	 */
	start(question: string, images?: ImageContent[], title?: string): Promise<boolean> {
		const input = question.trim();
		if (input === "--history") return this.#start("").then(opened => opened && !images?.length);
		if (!this.workspace || this.workspace.available?.() === false || this.ctx.focusedAgentId || this.ctx.collabGuest)
			return this.#start(question, undefined, undefined, images, title);
		return this.#startDurable(input, images, title);
	}

	async #durableWorkspace(): Promise<DurableWorkspace> {
		const owner = this.ctx.session;
		const sessionManager = owner.sessionManager;
		const sessionId = sessionManager.getSessionId();
		const artifactsDir = sessionManager.getArtifactsDir();
		const current = this.#durable;
		if (current?.owner === owner && current.sessionId === sessionId && current.artifactsDir === artifactsDir)
			return current;
		if (this.#openingDurable) return this.#openingDurable;
		const opening = (async () => {
			await this.#disposeDurable();
			const memory = memoryStores.get(sessionManager);
			const store =
				!artifactsDir && memory?.sessionId === sessionId
					? memory.store
					: await BtwSessionStore.open(artifactsDir ?? undefined, sessionManager.getCwd());
			try {
				if (owner !== this.ctx.session || sessionId !== sessionManager.getSessionId())
					throw new Error("Main session changed while opening BTW");
				const manager = new BtwManager({
					restoredThreads: store.getRecords(),
					appendEvent: event => store.appendEvent(event),
					removeSession: key => store.removeSession(key),
					flushEvents: () => store.flush(),
					closeEvents: () => store.close(),
					createConversation: (ref, checkpoint, sideOptions) => {
						const active = owner.model;
						const model =
							active?.provider === ref.provider && active.id === ref.id
								? active
								: owner.findModel(ref.provider, ref.id);
						if (!model) throw new Error(`BTW model is unavailable: ${ref.provider}/${ref.id}`);
						return owner.createEphemeralConversation(btwConversationPrompt, checkpoint, model, sideOptions);
					},
					createSideOptions: key => ({
						sessionManager: store.getSessionManager(key),
						onSessionClosed: closed => store.adoptClosedSession(key, closed),
						approveSummary: (summary, signal) => this.#approveSummary(workspace, key, summary, signal),
						onStatusChange: () => {
							if (this.#owns(workspace)) this.#refreshDurable();
						},
						sendToMainSession: summary => {
							if (!this.#owns(workspace)) throw new Error("Main session changed before BTW summary delivery");
							return owner.publishBtwSummary({
								threadKey: key,
								threadTitle: manager.thread(key)?.title ?? "BTW",
								summary,
							});
						},
					}),
					generateTitle: input => owner.generateTitle(input),
					nextKey: () => `btw-${Snowflake.next()}`,
					now: Date.now,
					onChange: () => {
						this.#refreshDurable();
						this.#pane?.syncDraft();
						if (this.#transitionCount > 0) return;
						for (const thread of manager.children) {
							const session = thread.conversation.session;
							if (!session || session.isCompacting) continue;
							const queue = sessionCommandQueue(session);
							if (queue.messages.length && !queue.holdsInput)
								void this.#flushThreadQueue(workspace, thread, session);
						}
					},
				});
				const workspace = { owner, sessionId, artifactsDir, manager };
				if (!artifactsDir) memoryStores.set(sessionManager, { sessionId, store });
				this.#durable = workspace;
				return workspace;
			} catch (error) {
				await store.close();
				throw error;
			}
		})();
		this.#openingDurable = opening;
		try {
			return await opening;
		} finally {
			if (this.#openingDurable === opening) this.#openingDurable = undefined;
		}
	}

	#owns(workspace: DurableWorkspace): boolean {
		return (
			this.#durable === workspace &&
			this.ctx.session === workspace.owner &&
			workspace.owner.sessionManager.getSessionId() === workspace.sessionId
		);
	}

	#refreshDurable(): void {
		this.#durableRevision.set(this.#durableRevision.peek() + 1);
		const quick = this.#quick;
		const thread = quick?.workspace.manager.thread(quick.key);
		if (!quick || !thread) return;
		const { request } = thread;
		const messages = request
			? [...request.messages, ...(request.streamMessage ? [request.streamMessage] : [])]
			: (thread.turns.at(-1)?.intermediateMessages ?? []);
		const calls = new Map<string, string>();
		for (const message of messages) {
			if (message.role !== "assistant") continue;
			for (const part of message.content) {
				if (part.type !== "toolCall") continue;
				const partialJson = message === request?.streamMessage ? getStreamingPartialJson(part) : undefined;
				const rawInput = part.customWireName !== undefined;
				const args = partialJson
					? decodeStreamedToolArgs(partialJson, {
							rawInput,
							fullArgs: part.arguments,
							streamingStringKeys: streamingStringKeysForTool(part.name, rawInput),
						})
					: part.arguments;
				const { summary, summaryIsToolIntent } = toolCallSummary(part.name, args);
				const detail = summaryIsToolIntent ? toolIntentLabel(summary) : summary;
				calls.set(part.id, sanitizeDisplaySingleLine(`${part.name.toUpperCase()} ${detail}`));
			}
		}
		quick.panel.setToolActivity([...calls.values()].join(" · "));
	}

	closeView(): void {
		this.workspace?.close();
	}

	async #disposeDurable(): Promise<void> {
		const workspace = this.#durable;
		if (!workspace) return;
		this.#dismissQuick(false);
		this.closeView();
		await workspace.paneClosed;
		for (const thread of workspace.manager.children) {
			const session = thread.conversation.session;
			if (session) this.#restoreThreadQueue(workspace, thread.key, session);
		}
		if (this.#owns(workspace)) await workspace.manager.dispose();
		else await workspace.manager.abandon();
		if (this.#durable === workspace) this.#durable = undefined;
	}

	async #startDurable(input: string, images?: ImageContent[], title?: string): Promise<boolean> {
		if (this.#starting || this.#branchInFlight || this.#transitionCount > 0) return false;
		const legacy = this.#activeRequest;
		if (legacy && getBtwLatestTurn(legacy.record).status === "running") {
			this.ctx.showStatus("A /btw question is still running. Wait for it or cancel it first.", { dim: true });
			return false;
		}
		if (input === "--clear" || input === "clear") {
			this.#dismissQuick(true);
			if (this.ctx.shell.native()) this.closeView();
			this.ctx.showStatus("Dismissed the inline BTW panel; the thread is kept", { dim: true });
			return !images?.length;
		}
		this.#starting = true;
		const generation = this.#generation;
		try {
			await this.ctx.sessionManager.ensureOnDisk();
			if (generation !== this.#generation) return false;
			const workspace = await this.#durableWorkspace();
			if (generation !== this.#generation || !this.#owns(workspace)) return false;
			this.#historyOverlay?.close();
			this.#focus.set(undefined);
			if (!input && !images?.length) return await this.#openDurable(workspace, this.#quick?.key);
			const { manager } = workspace;
			const previous = manager.activeKey;
			this.#dismissQuick(true);
			const key = this.#createThread(workspace, input, { title });
			if (!key) return false;
			if (this.#pane && previous) manager.select(previous);
			const quick = { workspace, key, panel: new BtwPanelState(title) };
			this.#quick = quick;
			this.#hideInline();
			this.ctx.shell.dock.slot("btw").set(() =>
				BtwPanel({
					question: input,
					state: quick.panel,
					canFollowUp: () => false,
					canBranch: () => this.canBranch(),
					onOpenThread: () => void this.handleOpenThread(),
					onClose: () => this.handleEscape(),
					onCancel: () => this.handleEscape(),
					onCopy: () => void this.handleCopy(),
					onBranch: () => void this.handleBranch(),
				}),
			);
			this.ctx.terminalActivity.set(quick, "working");
			const turn = manager.prompt(key, input, delta => quick.panel.appendText(delta), undefined, images);
			void turn
				.then(
					result => {
						if (!result) return;
						quick.panel.setAnswer(result.replyText);
						quick.panel.markComplete();
						if (this.#quick === quick || (manager.activeKey === key && this.#pane)) manager.markRead(key);
					},
					error => {
						if (manager.thread(key)?.phase === "error") quick.panel.markError(toError(error).message);
						else quick.panel.markAborted();
					},
				)
				.finally(() => this.ctx.terminalActivity.release(quick));
			await manager.flushEvents();
			return true;
		} catch (error) {
			this.ctx.showError(sanitizeErrorLine(`Cannot open /btw: ${toError(error).message}`));
			return false;
		} finally {
			this.#starting = false;
		}
	}

	handlesOpenThreadKey(): boolean {
		return this.#quick !== undefined && !this.#branchInFlight;
	}

	async handleOpenThread(): Promise<boolean> {
		const quick = this.#quick;
		return quick && this.handlesOpenThreadKey() ? this.#openDurable(quick.workspace, quick.key) : false;
	}

	#dismissQuick(cancel: boolean): void {
		const quick = this.#quick;
		if (!quick) return;
		if (cancel) this.handleCancel();
		this.#quick = undefined;
		quick.panel.close();
		this.ctx.shell.dock.slot("btw").clear();
	}

	async #openDurable(workspace: DurableWorkspace, key?: string): Promise<boolean> {
		if (!this.workspace || !this.#owns(workspace)) return false;
		const { manager } = workspace;
		try {
			await workspace.paneClosed;
			if (!this.#owns(workspace)) return false;
			if (key && !manager.select(key)) return false;
			const opened = await this.workspace.open((close, rows, columns, nativeSupports, writeRaw) => {
				const pane = new BtwConversationPane({
					cwd: workspace.owner.sessionManager.getCwd(),
					rows,
					columns,
					writeRaw,
					editInTerminal: nativeSupports ? undefined : this.workspace?.editInTerminal,
					...(nativeSupports ? { nativeSupports } : { mainSession: workspace.owner }),
					ansiWorkspace: nativeSupports ? undefined : this.ctx.shell.host?.ansiWorkspace,
					keybindings: this.ctx.keybindings,
					revision: this.#durableRevision,
					threads: () => manager.children,
					selected: () => (manager.activeKey === undefined ? undefined : manager.thread(manager.activeKey)),
					loadPresentation: key => {
						const thread = manager.thread(key);
						if (!thread || thread.conversation.extensionRunner) return;
						void manager.session(key).then(
							() => {
								if (this.#owns(workspace)) this.#refreshDurable();
							},
							error => {
								if (this.#owns(workspace) && manager.activeKey === key)
									this.ctx.showError(sanitizeErrorLine(error));
							},
						);
					},
					select: key => {
						manager.select(key);
						manager.markRead(key);
					},
					setDraft: (key, draft) => manager.setDraft(key, draft.text, draft.images, draft.imageLinks),
					persistDraft: key => manager.persistDraft(key),
					submit: (key, input, mode) => this.#sendThreadInput(workspace, key, input, mode),
					newThread: () => void this.#createThread(workspace, "", { reuseBlank: true }),
					cancel: key => this.#stopThread(workspace, key),
					retry: key => this.#retryThread(workspace, key),
					dequeue: key => this.#dequeueThread(workspace, key),
					editQueued: (key, message) => this.#editThreadQueue(workspace, key, message),
					delete: key => void this.#deleteThread(workspace, key),
					copy: key => {
						const reply = manager.thread(key)?.turns.at(-1)?.replyText;
						if (reply) void this.#copyAnswer(reply);
					},
					canPromote: key => this.#canPromote(workspace, key),
					promote: key => void this.#promote(workspace, key),
					close,
					showError: error => this.ctx.showError(sanitizeErrorLine(error)),
					dictation: this.ctx.dictationSpaceHold ? target => this.ctx.dictationSpaceHold(target) : undefined,
					hideThinking: () => this.ctx.hideThinkingBlock,
					proseOnlyThinking: () => this.ctx.proseOnlyThinking,
				});
				this.#pane = pane;
				return {
					surface: pane.surface,
					titleDetail: pane.titleDetail,
					ansiRail: pane.ansiRail,
					onKey: pane.onKey,
					isPrompt: isUserPrompt,
					intercept: pane.intercept,
					onPasteRequest: pane.onPasteRequest,
					dispose: () => {
						if (this.#pane !== pane) return pane.dispose();
						const pendingInput = new Set(pane.pendingPasteThreads());
						for (const thread of manager.children) {
							if ((threadSubmissions.get(thread)?.pending ?? 0) > 0) pendingInput.add(thread);
						}
						this.#pane = undefined;
						pane.dispose();
						workspace.paneClosed = (async () => {
							if (this.#owns(workspace)) {
								await manager.removeEmptyThreads(
									thread => pendingInput.has(thread) || (threadSubmissions.get(thread)?.pending ?? 0) > 0,
								);
							}
							await manager.flushEvents();
						})().catch(error => this.ctx.showError(sanitizeErrorLine(error)));
					},
				};
			});
			if (!opened || !this.#owns(workspace) || !this.#pane) return false;
			this.#dismissQuick(false);
			if (manager.activeKey) manager.markRead(manager.activeKey);
			return true;
		} catch (error) {
			if (this.#owns(workspace))
				this.ctx.showError(sanitizeErrorLine(`Could not open BTW pane: ${toError(error).message}`));
			return false;
		}
	}

	#createThread(
		workspace: DurableWorkspace,
		input: string,
		options?: { title?: string; reuseBlank?: boolean },
	): string | undefined {
		if (!this.#owns(workspace) || this.#branchInFlight || this.#transitionCount > 0) return undefined;
		if (options?.reuseBlank) {
			const { manager } = workspace;
			const active = manager.activeKey === undefined ? undefined : manager.thread(manager.activeKey);
			if (active?.phase === "ready" && active.request === undefined && active.turns.length === 0) return active.key;
		}
		const model = workspace.owner.model;
		const leafId = workspace.owner.sessionManager.getLeafId();
		if (!model || !leafId) {
			this.ctx.showError(!model ? "No active model available for BTW." : "Cannot start BTW before Main has a leaf");
			return undefined;
		}
		return workspace.manager.createChild(input, leafId, { provider: model.provider, id: model.id }, options?.title);
	}

	async #deleteThread(workspace: DurableWorkspace, key: string): Promise<void> {
		if (!this.#owns(workspace) || this.#branchInFlight || this.#transitionCount > 0) return;
		try {
			if ((await workspace.manager.remove(key, "deleted")) && this.#owns(workspace)) {
				if (this.#quick?.key === key) this.#dismissQuick(false);
				if (workspace.manager.children.length === 0) this.closeView();
			}
		} catch (error) {
			this.ctx.showError(sanitizeErrorLine(`Could not delete BTW thread: ${toError(error).message}`));
		}
	}

	#sendThreadInput(
		workspace: DurableWorkspace,
		source: string | undefined,
		input: BtwPaneDraft,
		mode: "steer" | "followUp",
	): boolean {
		if (!this.#owns(workspace) || this.#branchInFlight || this.#transitionCount > 0) return false;
		const text = input.text.trim();
		if (!text && !input.images.length) return false;
		const { manager } = workspace;
		const command = parseSlashCommand(text);
		if ((command?.name === "stop" || command?.name === "retry") && (command.args || input.images.length)) {
			this.ctx.showError(`Usage: /${command.name} (without arguments or attachments)`);
			return false;
		}
		let key = source;
		let question = text;
		if (command?.name === "new") {
			question = command.args;
			key = this.#createThread(workspace, question, { reuseBlank: !question && !input.images.length });
			if (!key) return false;
			if (source) {
				manager.setDraft(source, "");
				manager.persistDraft(source);
			}
			if (!question && !input.images.length) return true;
		} else if (command) {
			switch (command.name) {
				case "help":
					this.ctx.showStatus(
						"BTW: /new · /queue · /stop · /retry · /compact · /tree · /continue · /handoff · /promote · /delete",
					);
					return false;
				case "queue":
				case "compact":
				case "tree":
					break;
				case "delete":
					if (!key) return false;
					void this.#deleteThread(workspace, key);
					return true;
				case "stop":
					if (!key) return false;
					this.#stopThread(workspace, key);
					return true;
				case "continue":
					if (!key) return false;
					void manager
						.continuePaused(key)
						.then(result => {
							this.ctx.showStatus(`Resumed ${result.continued} paused BTW threads`);
							if (result.skipped.length) this.ctx.showError(result.skipped.join("; "));
						})
						.catch(error => this.ctx.showError(sanitizeErrorLine(error)));
					return true;
				case "retry":
					if (!key) return false;
					this.#retryThread(workspace, key);
					return true;
				case "handoff":
					if (!key) return false;
					void this.#handoff(workspace, key, command.args);
					return true;
				case "promote":
					if (!key || !this.#canPromote(workspace, key)) return false;
					void this.#promote(workspace, key);
					return true;
				default:
					if (lookupBuiltinSlashCommand(command.name) || this.ctx.isKnownSlashCommand(text)) {
						this.ctx.showError(`This command is not available in BTW: /${command.name}`);
						return false;
					}
			}
		}
		if (!key && (command?.name === "tree" || command?.name === "compact")) return false;
		key ??= this.#createThread(workspace, question);
		const thread = key && manager.thread(key);
		if (!thread) return false;
		const state = threadSubmissions.get(thread) ?? { tail: Promise.resolve(), generation: 0, pending: 0 };
		threadSubmissions.set(thread, state);
		state.pending++;
		const generation = state.generation;
		const stillCurrent = () =>
			this.#owns(workspace) &&
			this.#transitionCount === 0 &&
			manager.thread(thread.key) === thread &&
			generation === state.generation;
		const dispatch = state.tail.then(async () => {
			if (!stillCurrent()) throw new Error("BTW input interrupted before submission");
			const session = await manager.session(thread.key);
			if (!stillCurrent()) throw new Error("BTW input interrupted before submission");
			const result = await session.extensionRunner?.emitInput(question, input.images, "interactive");
			if (!stillCurrent()) throw new Error("BTW input interrupted before submission");
			if (result?.handled) return;
			const prepared = result?.text?.trim() ?? question;
			const images = result?.images ?? input.images;
			if (!prepared && !images.length) return;
			const imageLinks =
				result?.images === undefined
					? input.imageLinks
					: await materializeImageChipLinks(images, session.sessionManager);
			const messages = this.#parseThreadInput(prepared, images, imageLinks, mode);
			for (const [index, message] of messages.entries()) {
				try {
					if (!stillCurrent()) throw new Error("BTW input interrupted before submission");
					await this.#dispatchThread(workspace, thread, session, message);
				} catch (error) {
					if (index === 0) throw error;
					for (const remaining of messages.slice(index).reverse())
						this.#restoreThreadDraft(workspace, thread.key, remaining);
					this.ctx.showError(sanitizeErrorLine(error));
					return;
				}
			}
		});
		state.tail = dispatch
			.catch(error => {
				this.#restoreThreadDraft(workspace, thread.key, input);
				if (this.#owns(workspace)) this.ctx.showError(sanitizeErrorLine(error));
			})
			.finally(() => {
				state.pending--;
			});
		return true;
	}

	#parseThreadInput(
		question: string,
		images: ImageContent[],
		imageLinks: (string | undefined)[],
		mode: "steer" | "followUp",
	): CompactionQueuedMessage[] {
		const command = parseSlashCommand(question);
		const shorthand = parseQueueShorthand(question);
		const queueBody = command?.name === "queue" ? command.args : shorthand;
		const parts = queueBody === undefined ? [question] : splitQueuedMessages(queueBody);
		if (!parts.length && images.length) parts.push("");
		if (!parts.length) throw new Error("Usage: /queue <message>");
		const messages: CompactionQueuedMessage[] = parts.map((part, index) => ({
			text: part,
			mode: queueBody === undefined ? mode : "followUp",
			images: index === 0 ? images : undefined,
			imageLinks: index === 0 ? imageLinks : undefined,
		}));
		for (const message of messages) {
			const parsed = parseSlashCommand(message.text);
			if (!parsed) continue;
			if (parsed.name === "compact") {
				const compact = parseCompactArgs(parsed.args);
				const error =
					"error" in compact
						? compact.error
						: message.images?.length
							? "/compact does not accept attachments"
							: undefined;
				if (error) throw new Error(error);
			} else if (parsed.name === "tree" && queueBody === undefined) {
				if (message.mode === "steer" && (parsed.args || message.images?.length)) throw new Error("Usage: /tree");
			} else if (lookupBuiltinSlashCommand(parsed.name) || this.ctx.isKnownSlashCommand(message.text)) {
				throw new Error(
					queueBody === undefined
						? `This command is not available in BTW: /${parsed.name}`
						: `This command cannot be queued in BTW: /${parsed.name}`,
				);
			}
		}
		return messages;
	}

	#restoreThreadDraft(
		workspace: DurableWorkspace,
		key: string,
		input: { text: string; images?: ImageContent[]; imageLinks?: (string | undefined)[] },
	): void {
		const { manager } = workspace;
		const thread = manager.thread(key);
		if (!this.#owns(workspace) || !thread) return;
		const images = input.images ?? [];
		manager.setDraft(
			key,
			[shiftImageMarkers(input.text, thread.draftImages.length, images.length), thread.draft]
				.filter(Boolean)
				.join("\n\n"),
			[...thread.draftImages, ...images],
			[...thread.draftImageLinks, ...(input.imageLinks ?? images.map(() => undefined))],
		);
		manager.persistDraft(key);
		this.#pane?.restoreDraft(key);
	}

	async #dispatchThread(
		workspace: DurableWorkspace,
		thread: BtwThread,
		session: AgentSession,
		message: CompactionQueuedMessage,
		draining = false,
	): Promise<void> {
		const queue = sessionCommandQueue(session);
		const command = parseSlashCommand(message.text);
		if (command?.name === "tree") {
			if (message.mode !== "steer" || session.isStreaming || session.isCompacting || queue.holdsInput)
				throw new Error("Wait for this BTW thread before navigating its tree");
			if (
				!this.#pane?.showTree(thread.key, session, draft => {
					if (draft) this.#restoreThreadDraft(workspace, thread.key, draft);
					this.#refreshDurable();
				})
			)
				throw new Error("Open this BTW thread to navigate its tree");
			return;
		}
		if (!draining && (queue.holdsInput || session.isCompacting)) {
			queue.origin ??= conversationPosition(session.sessionManager);
			queue.messages.push(message);
			this.#refreshDurable();
			return;
		}
		if (command?.name === "compact") {
			const args = parseCompactArgs(command.args);
			if ("error" in args) throw new Error(args.error);
			const position = conversationPosition(session.sessionManager);
			if (message.mode === "followUp" || draining) {
				queue.request = { ...position, text: message.text, ...args };
				this.#refreshDurable();
				this.#watchThreadQueue(workspace, thread, session);
			} else {
				queue.origin = position;
				void session.compact(args.instructions, { mode: args.mode }).then(
					() => this.#flushThreadQueue(workspace, thread, session),
					error => {
						this.#restoreThreadQueue(workspace, thread.key, session);
						this.#restoreThreadDraft(workspace, thread.key, message);
						this.ctx.showError(sanitizeErrorLine(error));
					},
				);
				this.#refreshDurable();
			}
			return;
		}
		await this.#admitThread(workspace, thread, message);
	}

	#admitThread(workspace: DurableWorkspace, thread: BtwThread, message: CompactionQueuedMessage): Promise<void> {
		const { manager } = workspace;
		if (!this.#owns(workspace) || this.#transitionCount > 0 || manager.thread(thread.key) !== thread)
			return Promise.reject(new Error("BTW input interrupted before submission"));
		const admitted = Promise.withResolvers<void>();
		this.ctx.terminalActivity.set(message, "working");
		let accepted = false;
		void manager
			.prompt(
				thread.key,
				message.text,
				undefined,
				undefined,
				message.images,
				message.mode,
				() => {
					accepted = true;
					admitted.resolve();
				},
				false,
			)
			.then(
				() => {
					admitted.resolve();
					if (this.#pane && manager.activeKey === thread.key) manager.markRead(thread.key);
				},
				error => {
					admitted.reject(error);
					if (accepted && this.#owns(workspace) && toError(error).message !== USER_INTERRUPT_LABEL) {
						this.ctx.showError(sanitizeErrorLine(error));
					}
				},
			)
			.finally(() => this.ctx.terminalActivity.release(message));
		return admitted.promise;
	}

	#watchThreadQueue(workspace: DurableWorkspace, thread: BtwThread, session: AgentSession): void {
		const queue = sessionCommandQueue(session);
		if (queue.isRunning) return;
		const state = threadSubmissions.get(thread);
		void queue
			.run(session, {
				settleSubmissions: () => state?.tail ?? Promise.resolve(),
				hasPendingSubmission: () => false,
				isCurrent: () =>
					this.#owns(workspace) && workspace.manager.thread(thread.key)?.conversation.session === session,
				restore: () => this.#restoreThreadQueue(workspace, thread.key, session),
				changed: () => this.#refreshDurable(),
				execute: async request => {
					try {
						await session.compact(request.instructions, { mode: request.mode });
					} catch (error) {
						this.#restoreThreadQueue(workspace, thread.key, session);
						this.#restoreThreadDraft(workspace, thread.key, { text: `/queue ${request.text}` });
						throw error;
					}
				},
				flush: () => this.#flushThreadQueue(workspace, thread, session),
			})
			.catch(error => this.ctx.showError(sanitizeErrorLine(error)));
	}

	async #flushThreadQueue(workspace: DurableWorkspace, thread: BtwThread, session: AgentSession): Promise<void> {
		try {
			await sessionCommandQueue(session).drain(session, {
				execute: message => this.#dispatchThread(workspace, thread, session, message, true),
				restore: () => this.#restoreThreadQueue(workspace, thread.key, session),
				changed: () => this.#refreshDurable(),
			});
		} catch (error) {
			this.#restoreThreadQueue(workspace, thread.key, session);
			this.ctx.showError(sanitizeErrorLine(error));
		}
	}

	#restoreThreadQueue(workspace: DurableWorkspace, key: string, session: AgentSession): void {
		const { request, messages } = sessionCommandQueue(session).takeForRestore();
		for (const message of messages.reverse()) this.#restoreThreadDraft(workspace, key, message);
		if (request) this.#restoreThreadDraft(workspace, key, { text: `/queue ${request.text}` });
		this.#refreshDurable();
	}

	#stopThread(workspace: DurableWorkspace, key: string): void {
		const thread = workspace.manager.thread(key);
		if (!this.#owns(workspace) || !thread) return;
		const state = threadSubmissions.get(thread);
		if (state) state.generation++;
		const session = thread.conversation.session;
		if (session?.isStreaming) {
			const held = sessionCommandQueue(session).takeForRestore();
			const entries = queueEntriesForDraft(session.clearQueue({ forInterrupt: true }), held);
			if (entries.length) this.#restoreThreadDraft(workspace, key, mergeQueueEntries(entries, 0));
			this.#refreshDurable();
		} else if (session) {
			this.#restoreThreadQueue(workspace, key, session);
		}
		void workspace.manager.abort(key).catch(error => this.ctx.showError(sanitizeErrorLine(error)));
	}

	#retryThread(workspace: DurableWorkspace, key: string): void {
		if (!this.#owns(workspace) || this.#branchInFlight || this.#transitionCount > 0 || !workspace.manager.thread(key))
			return;
		void workspace.manager
			.session(key)
			.then(session => session.retry())
			.catch(error => this.ctx.showError(sanitizeErrorLine(error)));
	}

	#dequeueThread(workspace: DurableWorkspace, key: string): void {
		const session = workspace.manager.thread(key)?.conversation.session;
		if (!this.#owns(workspace) || !session) return;
		const queue = sessionCommandQueue(session);
		if (queue.isFlushing) return;
		const held = queue.messages.pop();
		const request = held ? undefined : queue.request;
		if (request) queue.request = undefined;
		const message = held ?? (request ? { text: `/queue ${request.text}` } : session.popLastQueuedMessage());
		if (message) this.#restoreThreadDraft(workspace, key, message);
		this.#refreshDurable();
	}

	#editThreadQueue(workspace: DurableWorkspace, key: string, edit: BtwQueueEdit): void {
		const session = workspace.manager.thread(key)?.conversation.session;
		if (!this.#owns(workspace) || !session) return;
		const queue = sessionCommandQueue(session);
		switch (edit.kind) {
			case "held": {
				const index = queue.messages.indexOf(edit.message);
				if (index < 0 || queue.drainingMessage === edit.message) return;
				queue.messages.splice(index, 1);
				this.#restoreThreadDraft(workspace, key, edit.message);
				break;
			}
			case "compact":
				if (queue.request !== edit.request) return;
				queue.request = undefined;
				this.#restoreThreadDraft(workspace, key, { text: `/queue ${edit.request.text}` });
				break;
			case "steering":
			case "followUp": {
				const message = session.takeQueuedMessageAt(edit.kind, edit.index, edit.text, edit.id);
				if (message) this.#restoreThreadDraft(workspace, key, message);
				break;
			}
		}
		this.#refreshDurable();
	}

	#completedMessages(thread: BtwThread) {
		if (thread.phase !== "ready") return undefined;
		const messages = projectBtwMessages(thread.conversation.sessionManager, thread.conversation.session);
		if (!messages.some(message => message.role === "user")) return undefined;
		const last = messages.findLast(message => message.role === "user" || message.role === "assistant");
		return last?.role === "assistant" && (last.stopReason === "stop" || last.stopReason === "length")
			? messages
			: undefined;
	}

	async #approveSummary(
		workspace: DurableWorkspace,
		key: string,
		summary: string,
		signal?: AbortSignal,
	): Promise<boolean> {
		if (signal?.aborted || !this.#owns(workspace) || workspace.owner.getSleepModeState()) return false;
		if (!(await this.#openDurable(workspace, key))) return false;
		const thread = workspace.manager.thread(key);
		if (!thread || !this.#owns(workspace) || workspace.owner.getSleepModeState()) return false;
		const approved = await this.#pane?.approve(thread.title, summary, signal);
		return approved === true && !signal?.aborted && this.#owns(workspace) && !workspace.owner.getSleepModeState();
	}

	async #handoff(workspace: DurableWorkspace, key: string, instruction: string): Promise<void> {
		const thread = workspace.manager.thread(key);
		const messages = thread && this.#completedMessages(thread);
		if (!messages) {
			this.ctx.showError("Wait for a completed BTW reply before handing off to Main");
			return;
		}
		const transcript: Message[] = [];
		for (const message of messages) {
			if (message.role === "user") transcript.push(message);
			else if (message.role === "assistant")
				transcript.push({ ...message, content: message.content.filter(block => block.type === "text") });
		}
		const handoff = prompt.render(btwHandoffPrompt, {
			conversation: serializeConversation(transcript),
			instruction: instruction || undefined,
		});
		try {
			if (!(await this.#approveSummary(workspace, key, handoff))) return;
			await workspace.owner.sendUserMessage(handoff, { deliverAs: "followUp" });
			this.ctx.showStatus("Handed BTW context to Main", { dim: true });
		} catch (error) {
			this.ctx.showError(sanitizeErrorLine(`Failed to hand off BTW context: ${toError(error).message}`));
		}
	}

	#canPromote(workspace: DurableWorkspace, key: string): boolean {
		if (
			!this.ctx.handleBtwPromotion ||
			!this.#owns(workspace) ||
			this.ctx.focusedAgentId ||
			this.#branchInFlight ||
			this.#transitionCount > 0 ||
			workspace.owner.isStreaming ||
			this.#hasDurableWork(workspace)
		)
			return false;
		const thread = workspace.manager.thread(key);
		return (
			thread !== undefined &&
			this.#completedMessages(thread) !== undefined &&
			workspace.owner.sessionManager.getEntry(thread.anchorLeafId) !== undefined
		);
	}

	#hasDurableWork(workspace: DurableWorkspace): boolean {
		return workspace.manager.children.some(thread => {
			const session = thread.conversation.session;
			return (
				thread.phase === "running" ||
				Boolean(session && (session.isCompacting || sessionCommandQueue(session).holdsInput))
			);
		});
	}

	async #promote(workspace: DurableWorkspace, key: string): Promise<boolean> {
		if (!this.#canPromote(workspace, key)) return false;
		const { manager } = workspace;
		const thread = manager.thread(key)!;
		const messages = this.#completedMessages(thread)!;
		const quick = this.#quick;
		this.#branchInFlight = true;
		quick?.panel.markBranching();
		try {
			await this.flush();
			const promoted = await this.ctx.handleBtwPromotion?.(
				{ anchorLeafId: thread.anchorLeafId, sessionId: workspace.sessionId, turns: [...thread.turns], messages },
				{
					prepare: async () => {
						if (!manager.preparePromotion(key)) throw new Error("BTW thread is no longer promotable");
						await manager.flushEvents();
					},
					rollback: async () => {
						if (manager.rollbackPromotion(key)) await manager.flushEvents();
					},
				},
			);
			if (!promoted) return false;
			try {
				await manager.completePromotion(key);
			} finally {
				await this.#disposeDurable();
			}
			return true;
		} catch (error) {
			this.ctx.showError(sanitizeErrorLine(`Cannot branch /btw: ${toError(error).message}`));
			return false;
		} finally {
			this.#branchInFlight = false;
			if (quick && this.#quick === quick) quick.panel.markComplete();
		}
	}

	async startFollowUp(
		recordId: string,
		question: string,
		signal?: AbortSignal,
		images?: ImageContent[],
	): Promise<boolean> {
		if (!question.trim() && !images?.length) return false;
		return this.#start(question, recordId, signal, images);
	}

	async #start(
		question: string,
		recordId?: string,
		signal?: AbortSignal,
		images?: ImageContent[],
		title?: string,
		spanTurn?: { span: BtwSpan; message: BtwSpanMessage },
	): Promise<boolean> {
		if (signal?.aborted) return false;
		// A span turn that cannot start says nothing: its message still reaches main the usual way.
		const refuse = (message: string): false => (spanTurn ? false : this.#hint(message));
		const fail = (message: string): false => (spanTurn ? false : this.#error(message));
		const trimmedQuestion = question.trim();
		if (this.#busy()) return refuse("A /btw action is in progress. Please wait.");
		const viewSession = this.ctx.focusedAgentId ? this.ctx.viewSession : this.ctx.session;
		const sessionId = this.#sessionManager.getSessionId();
		const active = this.#activeRequest;
		if (active && isRunning(active.record)) {
			if (active.session !== viewSession) {
				// Opening this view's store would dispose (cancel) the other view's live question.
				return refuse("A /btw question is still running in another session view. Wait for it or cancel it first.");
			}
			if ((trimmedQuestion || images?.length) && active.sessionId === sessionId)
				return refuse("A /btw question is still running. Open /btw to view it or cancel it first.");
		}
		this.#starting = true;
		try {
			const store = await this.#loadHistory();
			const generation = this.#generation;
			const stale = (): boolean =>
				signal?.aborted === true ||
				generation !== this.#generation ||
				store !== this.#store ||
				sessionId !== this.#sessionManager.getSessionId();
			if (stale()) return false;
			if (!trimmedQuestion && !images?.length) {
				this.#dismissQuick(false);
				const panel = this.#showHistory(store);
				// Tern: reopening lands on the side question put away while it answered.
				const active = this.#activeRequest;
				if (this.ctx.shell.native() && active?.store === store && this.#isActiveRequest(active)) {
					panel.showRecord(active.record.id);
				}
				return true;
			}
			// A just-cancelled/completed turn may still be publishing its checkpoint.
			await this.flush();
			if (stale()) return false;
			const previous = recordId ? store.getRecords().find(record => record.id === recordId) : undefined;
			if (recordId && (!previous || isRunning(previous)))
				return refuse("This side conversation is unavailable or still running.");
			if (!viewSession.model) return fail("No active model available for /btw.");
			await this.#sessionManager.ensureOnDisk();
			if (stale()) return false;
			this.#dismissQuick(false);
			if (!previous) this.#historyOverlay?.close();
			this.#activeRequest?.panel.close();
			const leafId = this.#sessionManager.getLeafId();
			const request: BtwRequest = {
				...beginBtwTurn(trimmedQuestion, leafId, previous, images, title),
				panel: new BtwPanelState(title),
				abortController: new AbortController(),
				question: trimmedQuestion,
				images,
				leafId,
				sessionId,
				session: viewSession,
				sessionManager: this.#sessionManager,
				store,
				textOnly: Boolean(this.ctx.collabGuest),
				persisted: false,
				// A span's blocks are how its messages reach main: always asked for, whatever `btw.inject` says.
				injectEnabled: spanTurn !== undefined || this.#injectEnabled(),
				span: spanTurn?.span,
				spanMessage: spanTurn?.message,
			};
			this.#activeRequest = request;
			// Tern draws the topic as a note in its transcript; the text renderer keeps the inline panel.
			const native = this.ctx.shell.native();
			// A span turn draws as its own transcript card, never the inline panel or a note.
			this.#visible = !spanTurn && !native && (!previous || !this.#historyOverlay);
			if (this.#visible) this.#mountInline(request);
			else this.ctx.shell.dock.slot("btw").clear();
			if (!(await this.#persist(request))) {
				if (this.#activeRequest === request) {
					this.#activeRequest = undefined;
					request.panel.close();
					this.#hideInline();
					this.#store = undefined;
					this.#storePromise = undefined;
					this.#historyPanel?.update(store.getRecords());
				}
				return false;
			}
			if (generation !== this.#generation || !this.#isActiveRequest(request) || !isRunning(request.record))
				return false;
			if (signal?.aborted) {
				// The initial checkpoint may already own a topic lease. Finish it as
				// cancelled before accepting another turn, without dispatching a model.
				this.handleCancel();
				await this.flush();
				return false;
			}
			this.#refreshHistory();
			const note = native ? this.#notes.get(request.record.id) : undefined;
			if (note) {
				note.record.set(request.record);
				note.folded.set(false);
			} else if (native && !previous && !spanTurn) this.#mountNote(this.#createNote(request.record, false));
			if (spanTurn) {
				spanTurn.span.record = request.record;
				const views = this.#asideTopics.get(request.record.id) ?? [];
				if (spanTurn.message.aside) views.push(spanTurn.message.aside);
				this.#asideTopics.set(request.record.id, views);
			}
			this.ctx.terminalActivity.set(request, "working");
			void this.#runRequest(request);
			return true;
		} catch (error) {
			return fail(`Cannot open /btw history: ${toError(error).message}`);
		} finally {
			this.#starting = false;
		}
	}

	#showHistory(store: BtwHistoryStore): BtwHistoryModel {
		if (this.#historyOverlay && this.#historyPanel) {
			this.#refreshHistory();
			return this.#historyPanel;
		}
		this.#hideInline();
		const historySessionId = this.#sessionManager.getSessionId();
		const [injectKey] = this.ctx.keybindings.keysFor("app.btw.inject");
		const isActive = (record: BtwHistoryRecord): boolean => record.id === this.#activeRequest?.record.id;
		const panel = new BtwHistoryModel({
			records: this.#historyRecords(store),
			// The terminal history reader scrolls two columns side by side; graphics need whole rows.
			showImages: this.ctx.shell.native() ? this.#showImages : undefined,
			onClose: () => this.#historyOverlay?.close(),
			onCopy: record => {
				const answer = getBtwCopyText(record);
				if (answer !== undefined) void this.#copyAnswer(answer, { historyRecordId: record.id });
			},
			onCancel: record => {
				if (isActive(record)) this.handleCancel();
			},
			canBranch: record => isActive(record) && this.canBranch(),
			onBranch: record => {
				if (isActive(record)) void this.handleBranch();
			},
			canFollowUp: record => !this.#busy() && !isRunning(record) && !this.#answering(),
			onFollowUp: (record, question, signal, images) =>
				historySessionId === this.#sessionManager.getSessionId()
					? this.startFollowUp(record.id, question, signal, images)
					: Promise.resolve(false),
			onPasteImage: () => this.ctx.handleImagePaste(),
			onPasteImagePath: path => this.ctx.handleImagePathPaste(path),
			spaceHoldKeys: this.ctx.keybindings.keysFor("app.stt.pushToTalk").map(canonicalKeyId),
			spaceHold: target => this.ctx.dictationSpaceHold(target),
			inject: this.#injectEnabled()
				? {
						state: (record, turnIndex) => this.#injectState(record, turnIndex),
						canSend: record => this.#canSend(record),
						send: record => void this.#inject(record),
					}
				: undefined,
			injectKey: injectKey === undefined ? undefined : canonicalKeyId(injectKey),
			terminalRows: () => this.ctx.shell.size().rows,
			// Tern has no inline panel: Esc puts the sheet away, `x` cancels.
			escapeHides: this.ctx.shell.native(),
		});
		this.#historyPanel = panel;
		// The sheet rebuilds its node on every change, so the overlay (stable) holds focus and feeds the model.
		const handle = this.ctx.shell.overlays.show(
			() =>
				jsx("overlay", {
					...(this.ctx.shell.native() ? btwHistorySheet(panel) : { size: "full", role: "omp.app.screen" }),
					onKey: (key: KeyEvent) => panel.key(key),
					onPaste: (paste: PasteEvent) => {
						if (!panel.composer) return false;
						panel.paste(paste.text);
						return true;
					},
					children: BtwHistoryPanel({ model: panel }),
				}),
			// The terminal sheet covers the whole screen: a prompt that asks for the keys meanwhile
			// (an ask, an approval) gets them when the sheet closes, not while it hides that prompt.
			{ onClose: () => this.#historyClosed(handle), blockUnderlyingFocus: !this.ctx.shell.native() },
		);
		this.#historyOverlay = handle;
		// Image pastes (Ctrl+V, dropped paths) attach to the follow-up being written.
		this.ctx.promptPasteTarget = {
			node: handle.node,
			attachImage: image => {
				const marker = panel.attachImage(image);
				if (marker) panel.insertText(marker);
			},
			setText: text => panel.setDraft({ text, cursor: text.length }),
			insertText: text => panel.insertText(text),
		};
		return panel;
	}

	#historyRecords(store: BtwHistoryStore): readonly BtwHistoryRecord[] {
		const records = store.getRecords();
		const request = this.#activeRequest;
		if (!request || request.store !== store) return records;
		return records.map(record => (record.id === request.record.id ? request.record : record));
	}

	#refreshHistory(): void {
		if (this.#historyPanel && this.#store) this.#historyPanel.update(this.#historyRecords(this.#store));
	}

	/** The history sheet closed (Esc, Close, or the shell closing every overlay); focus went back where it was. */
	#historyClosed(handle: OverlayHandle): void {
		if (this.#historyOverlay !== handle) return;
		this.#historyOverlay = undefined;
		this.#historyPanel?.dispose();
		this.#historyPanel = undefined;
		if (this.ctx.promptPasteTarget?.node === handle.node) this.ctx.promptPasteTarget = undefined;
		// Closing while a BTW still answers keeps it running: text mode returns
		// to its inline panel; Tern answers in its note, or says how to get back.
		const request = this.#activeRequest;
		if (!request || !this.#isActiveRequest(request) || !isRunning(request.record)) return;
		if (!this.ctx.shell.native()) {
			request.panel.setAnswer(getBtwLatestTurn(request.record).answer);
			this.#visible = true;
			this.#mountInline(request);
		} else if (!this.#notes.has(request.record.id)) {
			this.#hint("/btw is still answering in the background · /btw to reopen it");
		}
	}

	#mountInline(request: BtwRequest): void {
		this.ctx.shell.dock.slot("btw").set(() =>
			BtwPanel({
				question: btwQuestionText(request),
				images: request.images,
				showImages: this.#showImages,
				state: request.panel,
				canFollowUp: () => this.canFollowUp(),
				canBranch: () => this.canBranch(),
				canInject: request.injectEnabled ? () => this.canInject() : undefined,
				onCancel: () => this.handleCancel(),
				onClose: () => this.#hideInline(),
				onCopy: () => void this.handleCopy(),
				onBranch: () => void this.handleBranch(),
				onInject: () => this.handleInject(),
				onFollowUp: () => this.handleFollowUp(),
			}),
		);
	}

	#persist(request: BtwRequest, retry = false): Promise<boolean> {
		const terminal = getBtwLatestTurn(request.record).status !== "running" ? request.terminal?.promise : undefined;
		const pending = retry ? request.store.retry(request.record) : request.store.upsert(request.record, terminal);
		const write = pending.then(
			() => {
				request.persisted = true;
				this.#failedWrites.delete(request);
				return true;
			},
			error => {
				// An initial rejection never dispatched a model or owned a disk
				// checkpoint; terminal failures must survive removal from #writes.
				if (request.persisted) this.#failedWrites.set(request, toError(error));
				logger.error("BTW history save failed", { error });
				if (request.sessionId === request.sessionManager.getSessionId()) {
					this.#error(`Could not save /btw history: ${toError(error).message}`);
				}
				return false;
			},
		);
		this.#writes.add(write);
		const forget = () => this.#writes.delete(write);
		void write.then(forget, forget);
		return write;
	}

	#updateRequest(request: BtwRequest, patch: Partial<BtwHistoryTurn>): void {
		request.record = patchLatestBtwTurn(request.record, patch);
		const aside = request.spanMessage?.aside;
		if (aside) {
			const { answer, status, error } = getBtwLatestTurn(request.record);
			aside.turn.set({ question: aside.turn.peek().question, answer, status, ...(error ? { error } : {}) });
		}
	}

	#publish(request: BtwRequest): void {
		this.#refreshHistory();
		this.#notes.get(request.record.id)?.record.set(request.record);
	}

	async #runRequest(request: BtwRequest): Promise<void> {
		try {
			await this.#answer(request);
		} finally {
			if (request.span) this.#spanTurnSettled(request, request.span);
		}
	}

	async #answer(request: BtwRequest): Promise<void> {
		try {
			const startedAt = getBtwLatestTurn(request.record).createdAt;
			const replay = request.span?.replay;
			const options = {
				question: request.question,
				images: request.images,
				history: request.history,
				// A span carries its earlier turns whole, lookups included, not only their saved text.
				...(replay?.length ? { replay: [...replay] } : {}),
				// The same eligibility as the block and the key: no instruction where a block could never be sent.
				inject: request.injectEnabled,
				working: request.span !== undefined,
				conversationKey: request.conversationKey,
				onTextDelta: (delta: string) => {
					const latest = getBtwLatestTurn(request.record);
					if (latest.status !== "running") return;
					this.#updateRequest(request, { answer: latest.answer + delta, updatedAt: Date.now() });
					// A span turn's block steers main the moment it closes, while the rest of the answer streams.
					if (request.span) {
						const key = getBtwTurnKey(request.record);
						const held = this.#injects.has(key) ? undefined : getBtwInject(latest.answer + delta);
						if (held !== undefined) void this.#steerHeld(request, key, held);
					}
					if (!this.#isActiveRequest(request)) return;
					if (this.#visible) request.panel.appendText(delta);
					this.#publish(request);
				},
				signal: request.abortController.signal,
			};
			const result =
				request.textOnly || request.span
					? await runEphemeralBtwTurn(request.session, options)
					: await request.session.runBtwTurn({
							...options,
							checkpoint: request.store.getLoadedConversation(request.record.id),
							source: {
								threadKey: request.record.id,
								threadTitle: request.record.title ?? request.record.question,
							},
							onCheckpoint: async (checkpoint, phase) => {
								if (phase === "terminal") {
									request.terminal?.resolve(checkpoint);
									return;
								}
								options.signal.throwIfAborted();
								request.terminal = Promise.withResolvers();
								request.store.stageConversation(request.record.id, checkpoint);
								if (!(await this.#persist(request))) throw new Error("Could not save frozen BTW context");
							},
						});
			if (!isRunning(request.record)) return;
			const { replyText, assistantMessage } = result;
			if ("messages" in result)
				replay?.push(
					btwPromptMessage(
						request.question,
						request.images,
						{ inject: request.injectEnabled, working: true },
						startedAt,
					),
					...result.messages,
				);
			this.#updateRequest(request, { answer: replyText, status: "complete", updatedAt: Date.now() });
			// Only an answer asked with the inject instruction can be sent, even if the setting is turned on later;
			// a span turn's block may already be on its way.
			const key = getBtwTurnKey(request.record);
			const held = request.injectEnabled && !this.#injects.has(key) ? getBtwRecordInject(request.record) : undefined;
			// A span turn's block that never closed mid-stream (the final text differs) still steers main now.
			if (held !== undefined && request.span) void this.#steerHeld(request, key, held);
			else if (held !== undefined) this.#injects.set(key, "ready");
			if (this.#isActiveRequest(request)) {
				request.panel.setAnswer(replyText);
				request.panel.markComplete();
				// Tern: an answer folded away or left only in history says it is ready.
				if (this.ctx.shell.native() && !this.#historyOverlay) {
					const note = this.#notes.get(request.record.id);
					if (!note) this.ctx.showStatus("/btw answer ready · /btw to read it", feedback.hint);
					else if (note.folded.peek()) this.ctx.showStatus("/btw answer ready", feedback.hint);
				}
				if (isCopyable(request.panel)) {
					request.completed = {
						copyText: visibleAnswer(request.panel),
						assistantMessage: assistantMessageWithReplyText(assistantMessage, replyText),
					};
				}
			}
		} catch (error) {
			if (!isRunning(request.record)) return;
			const cancelled = request.abortController.signal.aborted;
			const message = toError(error).message;
			this.#updateRequest(request, {
				status: cancelled ? "cancelled" : "error",
				updatedAt: Date.now(),
				...(cancelled ? {} : { error: message }),
			});
			if (this.#isActiveRequest(request)) {
				if (cancelled) request.panel.markAborted();
				else request.panel.markError(message);
			}
		} finally {
			request.terminal?.resolve(undefined);
			this.ctx.terminalActivity.release(request);
		}
		this.#persist(request);
		if (this.#isActiveRequest(request)) this.#publish(request);
	}

	#hideInline(): void {
		const wasVisible = this.#visible;
		this.#visible = false;
		if (wasVisible) this.ctx.shell.dismissDock("btw");
		else this.ctx.shell.dock.slot("btw").clear();
	}

	#createNote(record: BtwHistoryRecord, folded: boolean): BtwNoteView {
		const note: BtwNoteView = {
			record: signal(record),
			folded: signal(folded),
			revision: signal(0),
			block: undefined,
		};
		this.#notes.set(record.id, note);
		return note;
	}

	/** Mounts `note` live (it changes as its topic does) before `before`, else at the transcript's end. */
	#mountNote(note: BtwNoteView, before?: TranscriptBlock): void {
		const id = note.record.peek().id;
		// The note swaps its face (folded line, open column) inside the block's own stable node.
		note.block = this.ctx.present(
			() =>
				BtwNote({
					record: note.record,
					showImages: this.#showImages,
					folded: note.folded,
					active: () => this.#focus() === id,
					revision: note.revision,
					host: this.#noteHost,
				}),
			{ live: true, ...(before ? { before } : {}) },
		);
	}

	/** A note's right-click entries: what can be done with its topic now; a press re-checks. */
	#noteMenu(record: BtwHistoryRecord, folded: boolean): TspMenuEntry[] {
		const entries: TspMenuEntry[] = [];
		const status = getBtwLatestTurn(record).status;
		if (status !== "running" && this.#notes.focusedId.peek() !== record.id)
			entries.push({ id: "btw-reply", label: "Follow up", icon: "corner-down-right" });
		if (this.#canSteer(record)) entries.push({ id: "btw-steer", label: "Steer with this", icon: "send" });
		if (this.#canSend(record)) entries.push({ id: "btw-inject", label: BTW_INJECT_LABEL });
		if (getBtwCopyText(record) !== undefined) entries.push({ id: "btw-copy", label: "Copy answer", icon: "copy" });
		if (this.#conversation(record) !== undefined)
			entries.push({ id: "btw-copy-conversation", label: "Copy conversation", icon: "copy" });
		if (this.#activeRequest?.record.id === record.id) {
			if (status === "running") entries.push({ id: "btw-stop", label: "Stop answer", icon: "stop" });
			else if (status === "complete" && !record.followUps?.length) {
				entries.push({ id: "btw-branch", label: "Branch into chat", icon: "branch" });
			}
		}
		entries.push(
			{ id: "btw-history", label: "Open in BTW history", icon: "history" },
			"-",
			folded ? { id: "btw-expand", label: "Expand" } : { id: "btw-fold", label: "Fold to one line" },
		);
		return entries;
	}

	/** A note's `<inject>` block: pending while a turn asked with the instruction streams, else as history shows it. */
	#noteInjectState(record: BtwHistoryRecord, turnIndex: number): BtwInjectState | undefined {
		if (getBtwTurns(record)[turnIndex]?.status !== "running") return this.#injectState(record, turnIndex);
		const request = this.#activeRequest;
		return request?.record.id === record.id && request.injectEnabled ? "pending" : undefined;
	}

	#runNoteAction(record: BtwHistoryRecord, action: BtwNoteAction): void {
		const focused = this.#focus.peek() === record.id;
		switch (action) {
			case "btw-focus":
				this.#focus.set(focused ? undefined : record.id);
				return;
			case "btw-blur":
				// A press outside the note; Tern sends one per press, so only the note still focused lets go.
				if (focused) this.#focus.set(undefined);
				return;
			case "btw-expand":
				this.#notes.get(record.id)?.folded.set(false);
				this.#focus.set(record.id);
				return;
			case "btw-fold":
				this.#notes.get(record.id)?.folded.set(true);
				if (focused) this.#focus.set(undefined);
				return;
			case "btw-copy": {
				const answer = getBtwCopyText(record);
				if (answer !== undefined) void this.#copyAnswer(answer);
				return;
			}
			case "btw-copy-conversation": {
				const conversation = this.#conversation(record);
				if (conversation !== undefined) void this.#copyAnswer(conversation, { what: "conversation" });
				return;
			}
			case "btw-inject":
				if (this.#canSend(record)) void this.#inject(record);
				return;
			case "btw-steer":
				if (this.#canSteer(record)) void this.#steer(record);
				return;
			case "btw-branch":
				void this.handleBranch();
				return;
			case "btw-stop":
				if (this.#activeRequest?.record.id === record.id) this.handleCancel();
				return;
			case "btw-history":
				if (this.#store) this.#showHistory(this.#store).showRecord(record.id);
				return;
		}
	}

	#threadNoteMenu(record: BtwHistoryRecord, folded: boolean): TspMenuEntry[] {
		const entries: TspMenuEntry[] = [{ id: "btw-open-thread", label: "Open thread" }];
		if (getBtwCopyText(record) !== undefined) entries.push({ id: "btw-copy", label: "Copy answer", icon: "copy" });
		if (this.#conversation(record) !== undefined)
			entries.push({ id: "btw-copy-conversation", label: "Copy conversation", icon: "copy" });
		if (isRunning(record)) entries.push({ id: "btw-stop", label: "Stop answer", icon: "stop" });
		else if (this.#durable && this.#canPromote(this.#durable, record.id)) {
			entries.push({ id: "btw-branch", label: "Branch into chat", icon: "branch" });
		}
		entries.push("-", folded ? { id: "btw-expand", label: "Expand" } : { id: "btw-fold", label: "Fold to one line" });
		return entries;
	}

	async #runThreadNoteAction(record: BtwHistoryRecord, action: BtwNoteCommand): Promise<void> {
		if (this.ctx.focusedAgentId || this.ctx.collabGuest) return;
		const workspace = this.#durable;
		switch (action) {
			case "btw-copy-conversation":
				return this.#runNoteAction(record, action);
			case "btw-open-thread":
				try {
					const owner = this.ctx.session;
					const sessionId = owner.sessionManager.getSessionId();
					const target = await this.#durableWorkspace();
					if (target.owner === owner && target.sessionId === sessionId && !this.ctx.focusedAgentId) {
						await this.#openDurable(target, record.id);
					}
				} catch (error) {
					this.#error(error);
				}
				return;
			case "btw-copy": {
				const answer = getBtwCopyText(record);
				if (answer !== undefined) await this.#copyAnswer(answer, { historyRecordId: record.id });
				return;
			}
			case "btw-stop":
				if (workspace && workspace.manager.thread(record.id)?.phase === "running") {
					this.#stopThread(workspace, record.id);
				}
				return;
			case "btw-branch":
				if (workspace) await this.#promote(workspace, record.id);
				return;
		}
	}

	async #placeThreadNotes(): Promise<void> {
		if (!this.workspace || this.workspace.available?.() === false || this.ctx.focusedAgentId || this.ctx.collabGuest)
			return;
		const owner = this.ctx.session;
		const manager = owner.sessionManager;
		const sessionId = manager.getSessionId();
		const artifacts = manager.getArtifactsDir();
		const ownedWorkspace = () => {
			const workspace = this.#durable;
			return workspace && this.#owns(workspace) ? workspace : undefined;
		};
		try {
			const workspace = ownedWorkspace();
			const saved = !workspace && artifacts ? await BtwSessionStore.readRecords(artifacts, manager.getCwd()) : [];
			if (
				owner !== this.ctx.session ||
				sessionId !== manager.getSessionId() ||
				artifacts !== manager.getArtifactsDir() ||
				this.ctx.focusedAgentId
			)
				return;
			const threads = ownedWorkspace()?.manager.children ?? saved;
			const records = threads.map(projectBtwThreadNote).filter(record => record !== undefined);
			this.#threadNotes.place(records, manager.getBranch());
		} catch (error) {
			logger.warn("BTW thread notes not restored", { error: toError(error).message });
		}
	}

	/**
	 * Tern: after a rebuild, puts the branch's topics back before the first newer message, folded
	 * unless already shown. Opens the view's history if needed, unless that would cancel a question
	 * answering in another view. Never rejects.
	 */
	async placeNotes(): Promise<void> {
		if (!this.ctx.shell.native()) return;
		if (this.#store && this.#storeKey === this.#viewStoreKey()) {
			this.#placeNotes(this.#store);
			return;
		}
		if (this.#answering() || this.#starting || this.#transitionCount > 0) return;
		const sessionId = this.#sessionManager.getSessionId();
		try {
			const store = await this.#loadHistory();
			if (store === this.#store && sessionId === this.#sessionManager.getSessionId()) this.#placeNotes(store);
		} catch (error) {
			logger.warn("BTW notes not restored", { error: toError(error).message });
		}
	}

	#placeNotes(store: BtwHistoryStore): void {
		const shown = new Set(untrack(this.ctx.shell.transcript.blocks));
		const onBranch = new Set<string>();
		// Message blocks in transcript order with when their message was created.
		const anchors: { at: number; block: TranscriptBlock }[] = [];
		for (const entry of this.#sessionManager.getBranch()) {
			onBranch.add(entry.id);
			if (entry.type !== "message") continue;
			const block = this.ctx.transcriptBlocks.get(entry.message);
			if (block && shown.has(block)) anchors.push({ at: entry.message.timestamp, block });
		}
		const notes = new Map<string, BtwNoteView>();
		const inserts: { before: TranscriptBlock | undefined; at: number; note: BtwNoteView }[] = [];
		for (const record of this.#historyRecords(store)) {
			if (record.leafId !== null && !onBranch.has(record.leafId)) continue;
			// A span topic draws as its cards while any is on screen; once a rebuild dropped them, as a note.
			if (this.#asideTopics.get(record.id)?.some(view => this.#cardShown(view, shown))) continue;
			const existing = this.#notes.get(record.id);
			const note = existing ?? this.#createNote(record, true);
			if (existing) note.record.set(record);
			notes.set(record.id, note);
			// Still in the transcript (a rebuild that kept it): it stays where it is.
			if (note.block && shown.has(note.block)) continue;
			const before = anchors.find(anchor => anchor.at > record.createdAt)?.block;
			inserts.push({ before, at: record.createdAt, note });
		}
		// Oldest first: notes before one anchor keep their order, each landing right before it.
		inserts.sort((a, b) => a.at - b.at);
		for (const { before, note } of inserts) this.#mountNote(note, before);
		this.#notes = notes;
		const focus = this.#focus.peek();
		if (focus !== undefined && !notes.has(focus)) this.#focus.set(undefined);
	}

	/** The request is current and its own session is still loaded, whichever view is on screen. */
	#isActiveRequest(request: BtwRequest): boolean {
		return this.#activeRequest === request && request.sessionId === request.sessionManager.getSessionId();
	}
}
