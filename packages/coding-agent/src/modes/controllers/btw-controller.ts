import { serializeConversation } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ImageContent, Message } from "@oh-my-pi/pi-ai";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { jsx, type KeyEvent, type PasteEvent, type Signal, signal, untrack } from "@oh-my-pi/pi-tui";
import { decodeStreamedToolArgs, streamingStringKeysForTool } from "@oh-my-pi/pi-tui/chat/tool-args-reveal";
import { replaceTabs } from "../../utils/text-width";
import { type TspMenuEntry, toolIntentLabel } from "@oh-my-pi/pi-wire";
import { logger, prompt, Snowflake, toError, withTimeout } from "@oh-my-pi/pi-utils";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";
import btwConversationPrompt from "../../prompts/system/btw-conversation.md" with { type: "text" };
import btwHandoffPrompt from "../../prompts/system/btw-handoff.md" with { type: "text" };
import type { AgentSession } from "../../session/agent-session";
import {
	type BtwHistoryRecord,
	type BtwHistoryTurn,
	BtwHistoryStore,
	getBtwCopyText,
	getBtwLatestTurn,
	getBtwRecordInject,
	getBtwTurnKey,
	getBtwTurns,
} from "../../session/btw-history";
import { beginBtwTurn, type BtwTurnCheckpoint, patchLatestBtwTurn, runTextOnlyBtwTurn } from "../../session/btw-turn";
import { BtwManager, type BtwThread } from "../../session/btw-manager";
import { BtwSessionStore } from "../../session/btw-session-store";
import type { BtwPromotionLifecycle, BtwPromotionRequest } from "../../session/btw-thread";
import { projectBtwMessages } from "../../session/ephemeral-conversation";
import { USER_INTERRUPT_LABEL } from "../../session/messages";
import { parseCompactArgs } from "../../session/compact-modes";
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

export interface BtwWorkspaceAdapter {
	available?(): boolean;
	open(
		create: (
			close: () => void,
			rows: () => number,
			columns: () => number,
			nativeSupports?: (kind: string) => boolean,
			writeRaw?: (data: string) => void,
			setTitle?: (title: string) => void,
			isPaneFocused?: () => Promise<boolean>,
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

interface BtwRequest {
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
	record: BtwHistoryRecord;
	history?: readonly BtwHistoryTurn[];
	/** A collab guest sees a replica and must not execute side tools. */
	textOnly: boolean;
	/** At least one checkpoint belongs to this request; later failures must block lifecycle changes. */
	persisted: boolean;
	conversationKey: string;
	/**
	 * `btw.inject` eligibility when the question was asked, fixed for the request's life so the
	 * prompt instruction, the highlighted block, and the inject key always agree.
	 */
	injectEnabled: boolean;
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
			continue;
		}
		if (part.type === "redactedThinking") continue;
		if (part.type !== "text") {
			content.push(part);
			continue;
		}
		if (replacedText) continue;
		content.push({ type: "text", text: replyText });
		replacedText = true;
	}
	if (!replacedText) content.push({ type: "text", text: replyText });
	return { ...assistantMessage, content, providerPayload: undefined };
}

/** A topic's transcript note (Tern): its signals outlive the block, which a rebuild may drop. */
interface BtwNoteView {
	readonly record: Signal<BtwHistoryRecord>;
	readonly folded: Signal<boolean>;
	/** Bumped when the host's answers (menu, inject states) changed. */
	readonly revision: Signal<number>;
	block: TranscriptBlock | undefined;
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
	#lastQuestion: string | undefined;
	#lastImages: ImageContent[] | undefined;
	#lastReplyText: string | undefined;
	#lastAssistantMessage: AssistantMessage | undefined;
	#lastLeafId: string | null | undefined;
	#lastSessionId: string | undefined;
	#branchInFlight = false;
	#lastCopyText: string | undefined;
	#copyInFlight = false;
	#visible = false;
	#starting = false;
	#transitionCount = 0;
	#generation = 0;
	#store: BtwHistoryStore | undefined;
	#storePromise: Promise<BtwHistoryStore> | undefined;
	#storeSessionId: string | undefined;
	#storeArtifactsDir: string | undefined;
	#storeScope: string | undefined;
	#historyPanel: BtwHistoryModel | undefined;
	#historyOverlay: OverlayHandle | undefined;
	/** Tern's transcript notes of the store's topics on the shown branch, by topic id. */
	readonly #notes = new Map<string, BtwNoteView>();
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
	 * Inject state per answer turn (`getBtwTurnKey`). Only turns answered in this process with
	 * the inject instruction and a closed block get an entry, so history from an earlier run, or
	 * an answer asked while injecting was off, never sends. Record ids are unique, so entries
	 * outlive session changes.
	 */
	readonly #injects = new Map<string, "ready" | "sending" | "sent">();
	/**
	 * Sends awaiting dispatch, by text: a prompt the session drops comes back here instead of the
	 * editor. An idle send keeps its entry until its turn settles, since the session reports drops
	 * by text alone; a typed prompt identical to the block dropped meanwhile would land here.
	 */
	readonly #droppedInjects = new Map<string, (prompt: DroppedPrompt) => void>();
	/** Turns whose send waits for startup-deferred extensions; `dispose()` cancels them back to ready. */
	readonly #awaitingExtensions = new Set<string>();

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
	) {}

	getPausedExitParticipants(): readonly PausedExitParticipant[] {
		return this.workspace ? [this.#pausedExit] : [];
	}

	/** /btw asks about the transcript on screen: the focused agent's session, else main. */
	get #sessionManager(): AgentViewSessionManager {
		return this.ctx.focusedAgentId ? this.ctx.viewSession.sessionManager : this.ctx.sessionManager;
	}

	/** Focused agents share main's artifacts directory; scope their history by session id. */
	get #historyScope(): string | undefined {
		return this.ctx.focusedAgentId ? this.#sessionManager.getSessionId() : undefined;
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
		if (request.session !== this.ctx.session || this.ctx.focusedAgentId) return false;
		return (
			this.#lastQuestion !== undefined &&
			this.#lastReplyText !== undefined &&
			this.#lastAssistantMessage !== undefined &&
			this.#lastLeafId !== undefined &&
			this.#lastSessionId !== undefined
		);
	}

	#branchUnavailableReason(): string | undefined {
		if (this.#branchInFlight) return "a branch is already in progress";
		if ([...this.#injects.values()].includes("sending")) return "a /btw prompt is still sending";
		if (this.#transitionCount > 0) return "a session operation is in progress";
		const request = this.#activeRequest;
		const shown = this.#answerShown() || (request !== undefined && this.#notes.has(request.record.id));
		if (!shown || !request || !isCopyable(request.panel)) return "the answer is not ready";
		if (request.session !== this.ctx.session || this.ctx.focusedAgentId)
			return "only main-session answers can be branched";
		// Inline branch promotion carries one pair; do not drop earlier side turns.
		if (request.history?.length) return "multi-turn side conversations remain in BTW history";
		if (!this.#lastQuestion || !this.#lastReplyText || !this.#lastAssistantMessage)
			return "the answer is unavailable";
		if (!this.#lastLeafId) return "the session has no branch point";
		if (
			this.#lastSessionId !== this.ctx.sessionManager.getSessionId() ||
			this.#lastLeafId !== this.ctx.sessionManager.getLeafId()
		)
			return "the session changed since /btw started";
		if (this.ctx.session.isStreaming) return "a turn is still running";
		return undefined;
	}

	canCopy(): boolean {
		if (this.#quick) return !this.#copyInFlight && isCopyable(this.#quick.panel);
		return (
			this.#visible &&
			!this.#copyInFlight &&
			this.#activeRequest !== undefined &&
			isCopyable(this.#activeRequest.panel) &&
			this.#lastCopyText !== undefined
		);
	}

	async #copyAnswer(answer: string, options?: { historyRecordId?: string }): Promise<boolean> {
		if (this.#copyInFlight || !answer.trim()) return false;
		this.#copyInFlight = true;
		// Clipboard writes settle asynchronously; the user may close this panel or
		// start another /btw before they do. Confirm only the still-active surface.
		const inlineRequest = options?.historyRecordId === undefined ? this.#activeRequest : undefined;
		try {
			await copyToClipboard(replaceTabs(answer).trim());
			this.ctx.showStatus("Copied /btw answer to clipboard");
			if (options?.historyRecordId !== undefined) this.#historyPanel?.markCopied(options.historyRecordId, answer);
			else if (inlineRequest && this.#visible && this.#activeRequest === inlineRequest)
				inlineRequest.panel.markCopied();
			return true;
		} catch (error) {
			this.ctx.showError(sanitizeErrorLine(error));
			return true;
		} finally {
			this.#copyInFlight = false;
		}
	}

	async handleCopy(): Promise<boolean> {
		const quick = this.#quick;
		if (quick && this.canCopy()) {
			const copied = await this.#copyAnswer(visibleAnswer(quick.panel));
			if (copied && this.#quick === quick) quick.panel.markCopied();
			return copied;
		}
		if (!this.canCopy() || this.#lastCopyText === undefined) return false;
		return this.#copyAnswer(this.#lastCopyText);
	}

	async handleBranch(): Promise<boolean> {
		const quick = this.#quick;
		if (quick) return this.#promote(quick.workspace, quick.key);
		const unavailableReason = this.#branchUnavailableReason();
		if (unavailableReason) {
			this.ctx.showStatus(`/btw branch unavailable: ${unavailableReason}`, { dim: true });
			return false;
		}
		const request = this.#activeRequest;
		const question = this.#lastQuestion;
		const images = this.#lastImages;
		const assistantMessage = this.#lastAssistantMessage;
		const leafId = this.#lastLeafId;
		const sessionId = this.#lastSessionId;
		if (!request || !question || !assistantMessage || !leafId || !sessionId) return false;
		this.#branchInFlight = true;
		request.panel.markBranching();
		try {
			await this.flush();
			await this.ctx.handleBtwBranch(question, assistantMessage, leafId, sessionId, images);
			return true;
		} catch (error) {
			this.ctx.showError(sanitizeErrorLine(`Cannot branch /btw: ${toError(error).message}`));
			return false;
		} finally {
			this.#branchInFlight = false;
			if (this.#activeRequest === request) request.panel.markComplete();
		}
	}

	handleEscape(): boolean {
		if (this.#branchInFlight) {
			this.ctx.showStatus("/btw branch is in progress", { dim: true });
			return true;
		}
		if (this.#quick) {
			this.#dismissQuick(true);
			return true;
		}
		if (this.#focus.peek() !== undefined) {
			this.#setFocus(undefined);
			return true;
		}
		if (!this.#visible) return false;
		if (this.handleCancel()) return true;
		this.#hideInline();
		return true;
	}

	canFollowUp(): boolean {
		const request = this.#activeRequest;
		return (
			this.#visible &&
			!this.#starting &&
			!this.#branchInFlight &&
			this.#transitionCount === 0 &&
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
		this.#inject(request.record);
		return true;
	}

	/**
	 * Whether side answers asked now may steer the main session: `btw.inject` is on, the main
	 * session is in view, and this host runs its turns (not a collab guest). Read once per
	 * surface (inline answer, history sheet), so one value gates the prompt instruction, the
	 * highlighted block, and the inject key there.
	 */
	#injectEnabled(): boolean {
		return cfgBtwInject.get(this.ctx.settings) && !this.ctx.focusedAgentId && !this.ctx.collabGuest;
	}

	/** The topic's latest answer is ready to send, and no branch or session move would race the new main-session turn. */
	#canSend(record: BtwHistoryRecord): boolean {
		return (
			!this.#starting &&
			!this.#branchInFlight &&
			this.#transitionCount === 0 &&
			this.#injects.get(getBtwTurnKey(record)) === "ready"
		);
	}

	/** How a turn's `<inject>` block shows in history: sent, pending on the latest turn, or plain text. */
	#injectState(record: BtwHistoryRecord, turnIndex: number): BtwInjectState | undefined {
		const state = this.#injects.get(getBtwTurnKey(record, turnIndex));
		if (state === "sent") return "sent";
		return state && turnIndex === getBtwTurns(record).length - 1 ? "pending" : undefined;
	}

	/**
	 * A prompt the session dropped before dispatch: if it is an inject in flight, take it back so
	 * the inject key stays its one retry path. Returns whether it was an inject.
	 */
	reclaimDroppedPrompt(prompt: DroppedPrompt): boolean {
		const reclaim = this.#droppedInjects.get(prompt.text);
		if (!reclaim) return false;
		this.#droppedInjects.delete(prompt.text);
		reclaim(prompt);
		return true;
	}

	/**
	 * Send the topic's steering prompt to the main session as a user message: a steer while the
	 * agent runs, else a new turn. Slash commands and templates are not expanded, so model-written
	 * text never runs as a command. The turn counts as sent once admitted. A send dropped or refused
	 * before it reached the transcript or the steer queue turns back to ready, with the inject key
	 * as its one retry path; a later failure keeps it sent, so it is never sent twice.
	 */
	#inject(record: BtwHistoryRecord): void {
		const text = getBtwRecordInject(record);
		if (!text) return;
		const key = getBtwTurnKey(record);
		const session = this.ctx.session;
		const settle = (sent: boolean, reason?: string): void => {
			this.#injects.set(key, sent ? "sent" : "ready");
			// Only the turn that was sent: a follow-up may have taken the panel while the send waited.
			const request = this.#activeRequest;
			if (request && getBtwTurnKey(request.record) === key) request.panel.setInjected(sent);
			this.#refreshHistory();
			this.#refreshNote(record.id);
			if (sent) return;
			if (reason) {
				this.ctx.showError(sanitizeErrorLine(`Cannot inject /btw prompt: ${reason}`));
				return;
			}
			const retry = actionKey("app.btw.inject", this.ctx.keybindings);
			this.ctx.showStatus(retry ? `/btw prompt not sent · ${retry} to retry` : "/btw prompt not sent", {
				dim: true,
			});
		};
		const send = (): void => {
			let admitted = false;
			let queued = false;
			let reclaimed = false;
			const lastUserMessage = () => session.messages.findLast(message => message.role === "user");
			const userBefore = lastUserMessage();
			const reclaim = (prompt: DroppedPrompt): void => {
				reclaimed = true;
				settle(false, prompt.reason);
			};
			this.#droppedInjects.set(text, reclaim);
			session
				.prompt(text, {
					expandPromptTemplates: false,
					streamingBehavior: "steer",
					throwOnDrop: true,
					onPromptQueued: () => {
						queued = true;
					},
					onPromptAdmitted: () => {
						admitted = true;
						settle(true);
					},
				})
				.then(
					// A drop while queueing resolves without admission: nothing was sent.
					() => {
						if (!admitted && !reclaimed) settle(false);
					},
					(error: unknown) => {
						if (reclaimed) return;
						const message = toError(error).message;
						// Already in the steer queue or the transcript: it was sent, so keep the mark.
						if (queued || lastUserMessage() !== userBefore) this.ctx.showError(sanitizeErrorLine(message));
						else settle(false, message);
					},
				)
				.finally(() => {
					if (this.#droppedInjects.get(text) === reclaim) this.#droppedInjects.delete(text);
				});
		};
		this.#injects.set(key, "sending");
		if (!session.hasPendingDeferredExtensions) {
			send();
			return;
		}
		// `prompt()` would wait for startup-deferred extensions before its own session-switch
		// checks run, so a `/new` in that wait could land this prompt in the new session. Wait
		// here instead: `dispose()` cancels the wait (and bumps the generation, so the late
		// settlement is ignored), and a session move in progress drops the send.
		const generation = this.#generation;
		const sessionId = this.ctx.sessionManager.getSessionId();
		this.#awaitingExtensions.add(key);
		session.loadDeferredExtensions().then(
			() => {
				if (generation !== this.#generation) return;
				this.#awaitingExtensions.delete(key);
				if (this.#transitionCount === 0 && sessionId === this.ctx.sessionManager.getSessionId()) send();
				else settle(false);
			},
			(error: unknown) => {
				if (generation !== this.#generation) return;
				this.#awaitingExtensions.delete(key);
				settle(false, toError(error).message);
			},
		);
	}

	handleCancel(): boolean {
		const quick = this.#quick;
		if (quick?.workspace.manager.thread(quick.key)?.phase === "running") {
			void quick.workspace.manager.abort(quick.key).catch(error => this.ctx.showError(sanitizeErrorLine(error)));
			return true;
		}
		const request = this.#activeRequest;
		if (!request || getBtwLatestTurn(request.record).status !== "running") return false;
		this.#updateRequest(request, { status: "cancelled", updatedAt: Date.now() });
		request.abortController.abort();
		this.ctx.terminalActivity.release(request);
		request.panel.markAborted();
		this.#updateNote(request.record);
		this.#persist(request);
		this.#refreshHistory();
		return true;
	}

	async dispose(): Promise<void> {
		this.#generation++;
		for (const key of this.#awaitingExtensions) this.#injects.set(key, "ready");
		this.#awaitingExtensions.clear();
		this.#transitionCount++;
		try {
			await this.#openingDurable?.catch(() => undefined);
			this.handleCancel();
			// A timeout must stop the caller before it moves/deletes the old path.
			// Keep the current view/store available until outstanding writes settle.
			await this.flush();
			await this.#disposeDurable();
			this.#closeHistory();
			this.#hideInline();
			this.#setFocus(undefined);
			this.#notes.clear();
			this.#activeRequest?.panel.close();
			this.#activeRequest = undefined;
			this.#clearCompletedState();
			this.#store = undefined;
			this.#storePromise = undefined;
			this.#storeSessionId = undefined;
			this.#storeArtifactsDir = undefined;
			this.#storeScope = undefined;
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
		const failuresAtStart = [...this.#failedWrites.keys()];
		for (const request of failuresAtStart) await this.#persist(request, true);
		while (this.#writes.size > 0) await Promise.all(this.#writes);
		const failure = this.#failedWrites.values().next().value;
		if (failure) {
			throw new Error(
				sanitizeErrorLine(
					`BTW history could not be saved: ${sanitizeErrorLine(failure)}. The session operation was stopped; retry after fixing storage. Unsaved answers remain in /btw.`,
					TRUNCATE_LENGTHS.RECAP,
				),
				{ cause: failure },
			);
		}
	}

	async withSessionMove(operation: () => Promise<boolean>): Promise<boolean> {
		if (
			this.#starting ||
			this.#branchInFlight ||
			this.#transitionCount > 0 ||
			(this.#durable && this.#hasDurableWork(this.#durable)) ||
			(this.#activeRequest && getBtwLatestTurn(this.#activeRequest.record).status === "running")
		) {
			this.ctx.showStatus("Wait for the current /btw answer to finish or cancel it before moving.", { dim: true });
			return false;
		}
		this.#transitionCount++;
		try {
			await this.flush();
			const moved = await operation();
			if (moved) await this.dispose();
			return moved;
		} catch (error) {
			this.ctx.showError(sanitizeErrorLine(error));
			return false;
		} finally {
			this.#transitionCount--;
		}
	}

	/** Whether the store opened (or opening) is the one of the session view on screen. */
	#storeMatchesView(): boolean {
		return (
			this.#storeSessionId === this.#sessionManager.getSessionId() &&
			this.#storeArtifactsDir === (this.#sessionManager.getArtifactsDir() ?? undefined) &&
			this.#storeScope === this.#historyScope
		);
	}

	async #loadHistory(): Promise<BtwHistoryStore> {
		const sessionId = this.#sessionManager.getSessionId();
		const artifactsDir = this.#sessionManager.getArtifactsDir() ?? undefined;
		const scope = this.#historyScope;
		if (!this.#storeMatchesView()) {
			this.#generation++;
			if (this.#activeRequest && getBtwLatestTurn(this.#activeRequest.record).status === "running")
				this.handleCancel();
			await this.flush();
			this.#closeHistory();
			if (this.#activeRequest) {
				this.#hideInline();
				this.#activeRequest.panel.close();
				this.#activeRequest = undefined;
			}
			this.#setFocus(undefined);
			this.#notes.clear();
			this.#clearCompletedState();
			this.#store = undefined;
			this.#storePromise = undefined;
			if (
				this.#sessionManager.getSessionId() !== sessionId ||
				(this.#sessionManager.getArtifactsDir() ?? undefined) !== artifactsDir ||
				this.#historyScope !== scope
			) {
				throw new Error("The session changed while opening BTW history.");
			}
			this.#storeSessionId = sessionId;
			this.#storeArtifactsDir = artifactsDir;
			this.#storeScope = scope;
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
					getAnchorLeafId: () => sessionManager.getLeafId(),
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
		quick.panel.toolActivity.set([...calls.values()].join(" · "));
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
			this.#closeHistory();
			this.#setFocus(undefined);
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
		this.ctx.terminalActivity.release(quick);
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
			const opened = await this.workspace.open((close, rows, columns, supports, write, setTitle, focused) => {
				if (key === undefined) this.#createThread(workspace, "", { reuseBlank: true });
				const pane = new BtwConversationPane({
					cwd: workspace.owner.sessionManager.getCwd(),
					rows,
					columns,
					setTitle,
					isPaneFocused: focused,
					nativeSupports: supports,
					mainSession: workspace.owner,
					settings: workspace.owner.settings,
					ansiWorkspace: supports ? undefined : this.ctx.shell?.host?.ansiWorkspace,
					writeRaw: write,
					editInTerminal: supports ? undefined : this.workspace?.editInTerminal,
					keybindings: this.ctx.keybindings,
					revision: this.#durableRevision,
					threads: () => manager.children,
					selected: () => (manager.activeKey === undefined ? undefined : manager.thread(manager.activeKey)),
					loadPresentation: key => {
						const thread = manager.thread(key);
						if (!thread?.started || thread.conversation.session) return;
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
			if (active?.phase === "ready" && !active.started && !active.request) return active.key;
		}
		const model = workspace.owner.model;
		const leafId = workspace.owner.sessionManager.getLeafId();
		if (!model) {
			this.ctx.showError("No active model available for BTW.");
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
			const result = await session.emitInteractiveInput(question, input.images);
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
		this.ctx.terminalActivity.set(thread, "working");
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
			.finally(() => this.ctx.terminalActivity.release(thread));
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
		if (
			!this.#owns(workspace) ||
			this.#branchInFlight ||
			this.#transitionCount > 0 ||
			!workspace.manager.thread(key)?.started
		)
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
				if (index < 0 || (index === 0 && queue.isFlushing)) return;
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
		const anchor = thread?.anchorLeafId;
		return (
			thread !== undefined &&
			anchor != null &&
			this.#completedMessages(thread) !== undefined &&
			workspace.owner.sessionManager.getEntry(anchor) !== undefined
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
				{ anchorLeafId: thread.anchorLeafId!, sessionId: workspace.sessionId, turns: [...thread.turns], messages },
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
	): Promise<boolean> {
		if (signal?.aborted) return false;
		const trimmedQuestion = question.trim();
		if (this.#starting || this.#branchInFlight || this.#transitionCount > 0) {
			this.ctx.showStatus("A /btw action is in progress. Please wait.", { dim: true });
			return false;
		}
		const viewSession = this.ctx.focusedAgentId ? this.ctx.viewSession : this.ctx.session;
		const active = this.#activeRequest;
		if (active && getBtwLatestTurn(active.record).status === "running") {
			if (active.session !== viewSession) {
				// Opening this view's store would dispose (cancel) the other view's live question.
				this.ctx.showStatus(
					"A /btw question is still running in another session view. Wait for it or cancel it first.",
					{ dim: true },
				);
				return false;
			}
			if ((trimmedQuestion || images?.length) && active.sessionId === this.#sessionManager.getSessionId()) {
				this.ctx.showStatus("A /btw question is still running. Open /btw to view it or cancel it first.", {
					dim: true,
				});
				return false;
			}
		}
		const originalSessionId = this.#sessionManager.getSessionId();
		this.#starting = true;
		try {
			const store = await this.#loadHistory();
			const generation = this.#generation;
			const sessionId = this.#sessionManager.getSessionId();
			if (signal?.aborted || store !== this.#store || sessionId !== originalSessionId) return false;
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
			if (
				signal?.aborted ||
				generation !== this.#generation ||
				store !== this.#store ||
				sessionId !== this.#sessionManager.getSessionId()
			)
				return false;
			const previous = recordId ? store.getRecords().find(record => record.id === recordId) : undefined;
			if (recordId && (!previous || getBtwLatestTurn(previous).status === "running")) {
				this.ctx.showStatus("This side conversation is unavailable or still running.", { dim: true });
				return false;
			}
			if (!viewSession.model) {
				this.ctx.showError("No active model available for /btw.");
				return false;
			}
			await this.#sessionManager.ensureOnDisk();
			const textOnly = Boolean(this.ctx.collabGuest);
			if (signal?.aborted || generation !== this.#generation || sessionId !== this.#sessionManager.getSessionId())
				return false;
			this.#dismissQuick(false);
			if (!previous) this.#closeHistory();
			this.#activeRequest?.panel.close();
			this.#clearCompletedState();
			const leafId = this.#sessionManager.getLeafId();
			const { record, history, conversationKey } = beginBtwTurn(trimmedQuestion, leafId, previous, images, title);
			const injectEnabled = this.#injectEnabled();
			const request: BtwRequest = {
				panel: new BtwPanelState(title),
				abortController: new AbortController(),
				question: trimmedQuestion,
				images,
				leafId,
				sessionId,
				session: viewSession,
				sessionManager: this.#sessionManager,
				store,
				record,
				history,
				textOnly,
				conversationKey,
				persisted: false,
				injectEnabled,
			};
			this.#activeRequest = request;
			// Tern draws the topic as a note in its transcript; the text renderer keeps the inline panel.
			const native = this.ctx.shell.native();
			this.#visible = !native && (!previous || !this.#historyOverlay);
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
			if (
				generation !== this.#generation ||
				!this.#isActiveRequest(request) ||
				getBtwLatestTurn(request.record).status !== "running"
			)
				return false;
			if (signal?.aborted) {
				// The initial checkpoint may already own a topic lease. Finish it as
				// cancelled before accepting another turn, without dispatching a model.
				this.handleCancel();
				await this.flush();
				return false;
			}
			this.#refreshHistory();
			if (native) this.#showNote(request.record, { append: !previous });
			this.ctx.terminalActivity.set(request, "working");
			void this.#runRequest(request);
			return true;
		} catch (error) {
			this.ctx.showError(sanitizeErrorLine(`Cannot open /btw history: ${toError(error).message}`));
			return false;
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
		const panel = new BtwHistoryModel({
			records: this.#historyRecords(store),
			onClose: () => this.#closeHistory(),
			onCopy: record => {
				const answer = getBtwCopyText(record);
				if (answer !== undefined) void this.#copyAnswer(answer, { historyRecordId: record.id });
			},
			onCancel: record => {
				if (this.#activeRequest?.record.id === record.id) this.handleCancel();
			},
			canBranch: record => record.id === this.#activeRequest?.record.id && this.canBranch(),
			onBranch: record => {
				if (record.id !== this.#activeRequest?.record.id) return;
				void this.handleBranch();
			},
			canFollowUp: record =>
				!this.#starting &&
				!this.#branchInFlight &&
				this.#transitionCount === 0 &&
				getBtwLatestTurn(record).status !== "running" &&
				(!this.#activeRequest || getBtwLatestTurn(this.#activeRequest.record).status !== "running"),
			onFollowUp: (record, question, signal, images) => {
				if (historySessionId !== this.#sessionManager.getSessionId()) {
					return Promise.resolve(false);
				}
				return this.startFollowUp(record.id, question, signal, images);
			},
			onPasteImage: () => this.ctx.handleImagePaste(),
			onPasteImagePath: path => this.ctx.handleImagePathPaste(path),
			spaceHoldKeys: this.ctx.keybindings.keysFor("app.stt.pushToTalk").map(canonicalKeyId),
			spaceHold: target => this.ctx.dictationSpaceHold(target),
			inject: this.#injectEnabled()
				? {
						state: (record, turnIndex) => this.#injectState(record, turnIndex),
						canSend: record => this.#canSend(record),
						send: record => this.#inject(record),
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
			{ onClose: () => this.#historyClosed(handle) },
		);
		this.#historyOverlay = handle;
		// Image pastes (Ctrl+V, dropped paths) attach to the follow-up being written.
		this.ctx.promptPasteTarget = {
			node: handle.node,
			attachImage: image => {
				const marker = panel.attachImage(image);
				if (marker) panel.paste(marker);
			},
			setText: text => panel.setDraft({ text, cursor: text.length }),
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

	#closeHistory(): void {
		this.#historyOverlay?.close();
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
		if (request && this.#isActiveRequest(request) && getBtwLatestTurn(request.record).status === "running") {
			if (this.ctx.shell.native()) {
				if (!this.#notes.has(request.record.id)) {
					this.ctx.showStatus("/btw is still answering in the background · /btw to reopen it", { dim: true });
				}
			} else {
				request.panel.setAnswer(getBtwLatestTurn(request.record).answer);
				this.#visible = true;
				this.#mountInline(request);
			}
		}
	}

	/** Shows `request`'s inline panel in the `btw` slot above the composer. */
	#mountInline(request: BtwRequest): void {
		this.ctx.shell.dock.slot("btw").set(() =>
			BtwPanel({
				question: request.question,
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
					this.ctx.showError(sanitizeErrorLine(`Could not save /btw history: ${toError(error).message}`));
				}
				return false;
			},
		);
		this.#writes.add(write);
		void write.then(
			() => this.#writes.delete(write),
			() => this.#writes.delete(write),
		);
		return write;
	}

	#updateRequest(request: BtwRequest, patch: Partial<BtwHistoryTurn>): void {
		request.record = patchLatestBtwTurn(request.record, patch);
	}

	async #runRequest(request: BtwRequest): Promise<void> {
		try {
			const options = {
				question: request.question,
				images: request.images,
				history: request.history,
				// The same eligibility as the block and the key: no instruction where a block could never be sent.
				inject: request.injectEnabled,
				conversationKey: request.conversationKey,
				onTextDelta: (delta: string) => {
					const latest = getBtwLatestTurn(request.record);
					if (latest.status !== "running") return;
					this.#updateRequest(request, { answer: latest.answer + delta, updatedAt: Date.now() });
					if (this.#isActiveRequest(request)) {
						if (this.#visible) request.panel.appendText(delta);
						this.#refreshHistory();
						this.#updateNote(request.record);
					}
				},
				signal: request.abortController.signal,
			};
			const { replyText, assistantMessage } = request.textOnly
				? await runTextOnlyBtwTurn(request.session, options)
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
			if (getBtwLatestTurn(request.record).status !== "running") return;
			this.#updateRequest(request, { answer: replyText, status: "complete", updatedAt: Date.now() });
			// Only an answer asked with the inject instruction can be sent, even if the setting is turned on later.
			if (request.injectEnabled && getBtwRecordInject(request.record) !== undefined) {
				this.#injects.set(getBtwTurnKey(request.record), "ready");
			}
			if (this.#isActiveRequest(request)) {
				request.panel.setAnswer(replyText);
				request.panel.markComplete();
				// Tern: an answer folded away or left only in history says it is ready.
				if (this.ctx.shell.native() && !this.#historyOverlay) {
					const note = this.#notes.get(request.record.id);
					if (!note) this.ctx.showStatus("/btw answer ready · /btw to read it");
					else if (note.folded.peek()) this.ctx.showStatus("/btw answer ready");
				}
				const copyText = isCopyable(request.panel) ? visibleAnswer(request.panel) : undefined;
				if (copyText !== undefined) {
					this.#lastQuestion = request.question;
					this.#lastImages = request.images;
					this.#lastReplyText = replyText;
					this.#lastCopyText = copyText;
					this.#lastAssistantMessage = assistantMessageWithReplyText(assistantMessage, replyText);
					this.#lastLeafId = request.leafId;
					this.#lastSessionId = request.sessionId;
				} else this.#clearCompletedState();
			}
		} catch (error) {
			if (getBtwLatestTurn(request.record).status !== "running") return;
			const cancelled = request.abortController.signal.aborted;
			const message = error instanceof Error ? error.message : String(error);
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
		if (this.#isActiveRequest(request)) {
			this.#refreshHistory();
			this.#updateNote(request.record);
		}
	}

	#hideInline(): void {
		this.#visible = false;
		this.ctx.shell.dock.slot("btw").clear();
	}

	/** Makes the composer talk to topic `id`'s note (undefined: back to the chat); the note rings while it does. */
	#setFocus(id: string | undefined): void {
		// The composer's role, chip and placeholder and the notes' rings follow the signal.
		this.#focus.set(id);
	}

	#updateNote(record: BtwHistoryRecord): void {
		this.#notes.get(record.id)?.record.set(record);
	}

	/** The host's answers for the note (menu, inject states) changed. */
	#refreshNote(id: string): void {
		const note = this.#notes.get(id);
		if (note) note.revision.set(note.revision.peek() + 1);
	}

	/** Tern: the topic's note, updated in place, or (`append`) a new one at the transcript's end. */
	#showNote(record: BtwHistoryRecord, options: { append: boolean }): void {
		const note = this.#notes.get(record.id);
		if (note) {
			note.record.set(record);
			note.folded.set(false);
			return;
		}
		if (!options.append) return;
		this.#mountNote(this.#createNote(record, { folded: false }));
	}

	#createNote(record: BtwHistoryRecord, options: { folded: boolean }): BtwNoteView {
		const note: BtwNoteView = {
			record: signal(record),
			folded: signal(options.folded),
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
		if (getBtwCopyText(record) !== undefined) entries.push({ id: "btw-copy", label: "Copy answer", icon: "copy" });
		if (this.#canSend(record)) entries.push({ id: "btw-inject", label: BTW_INJECT_LABEL });
		const status = getBtwLatestTurn(record).status;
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
		const note = this.#notes.get(record.id);
		switch (action) {
			case "btw-focus":
				this.#setFocus(this.#focus.peek() === record.id ? undefined : record.id);
				return;
			case "btw-blur":
				// A press outside the note; Tern sends one per press, so only the note still focused lets go.
				if (this.#focus.peek() === record.id) this.#setFocus(undefined);
				return;
			case "btw-expand":
				note?.folded.set(false);
				this.#setFocus(record.id);
				return;
			case "btw-fold":
				note?.folded.set(true);
				if (this.#focus.peek() === record.id) this.#setFocus(undefined);
				return;
			case "btw-copy": {
				const answer = getBtwCopyText(record);
				if (answer !== undefined) void this.#copyAnswer(answer);
				return;
			}
			case "btw-inject":
				if (this.#canSend(record)) this.#inject(record);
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

	/**
	 * Tern: puts the topics asked on the transcript's branch back into it after a rebuild, each
	 * before the first message newer than it, folded unless already shown in this process. Opens
	 * the view's history first when it is not open, unless that would cancel a question still
	 * answering in another view. Resolves once placed (or skipped); never rejects.
	 */
	async placeNotes(): Promise<void> {
		if (!this.ctx.shell.native()) return;
		if (this.#store && this.#storeMatchesView()) {
			this.#placeNotes(this.#store);
			return;
		}
		const active = this.#activeRequest;
		const answering = active !== undefined && getBtwLatestTurn(active.record).status === "running";
		if (answering || this.#starting || this.#transitionCount > 0) return;
		const sessionId = this.#sessionManager.getSessionId();
		try {
			const store = await this.#loadHistory();
			if (store === this.#store && sessionId === this.#sessionManager.getSessionId()) this.#placeNotes(store);
		} catch (error) {
			logger.warn("BTW notes not restored", { error: toError(error).message });
		}
	}

	#placeNotes(store: BtwHistoryStore): void {
		const blocks = untrack(this.ctx.shell.transcript.blocks);
		const shown = new Map<TranscriptBlock, number>();
		blocks.forEach((block, index) => shown.set(block, index));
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
			const existing = this.#notes.get(record.id);
			const note = existing ?? this.#createNote(record, { folded: true });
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
		this.#notes.clear();
		for (const [id, note] of notes) this.#notes.set(id, note);
		const focus = this.#focus.peek();
		if (focus !== undefined && !notes.has(focus)) this.#setFocus(undefined);
	}

	#clearCompletedState(): void {
		this.#lastQuestion = undefined;
		this.#lastImages = undefined;
		this.#lastReplyText = undefined;
		this.#lastAssistantMessage = undefined;
		this.#lastCopyText = undefined;
		this.#lastLeafId = undefined;
		this.#lastSessionId = undefined;
	}

	/** The request is current and its own session is still loaded, whichever view is on screen. */
	#isActiveRequest(request: BtwRequest): boolean {
		return this.#activeRequest === request && request.sessionId === request.sessionManager.getSessionId();
	}
}
