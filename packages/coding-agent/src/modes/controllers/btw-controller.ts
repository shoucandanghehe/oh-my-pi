import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { serializeConversation } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ImageContent, Message } from "@oh-my-pi/pi-ai";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { jsx, type KeyEvent, type PasteEvent, signal } from "@oh-my-pi/pi-tui";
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
import {
	beginBtwTurn,
	type BtwTurnCheckpoint,
	type BtwTurnStart,
	patchLatestBtwTurn,
	runTextOnlyBtwTurn,
} from "../../session/btw-turn";
import { BtwManager, type BtwThread } from "../../session/btw-manager";
import { BtwSessionStore } from "../../session/btw-session-store";
import type { BtwPromotionLifecycle, BtwPromotionRequest } from "../../session/btw-thread";
import { EphemeralConversation, projectBtwMessages } from "../../session/ephemeral-conversation";
import { USER_INTERRUPT_LABEL } from "../../session/messages";
import { parseCompactArgs } from "../../session/compaction";
import {
	type CompactionQueuedMessage,
	queueEntriesForDraft,
	sessionCommandQueue,
	takeHeldForEdit,
} from "../../session/session-command-queue";
import { lookupBuiltinSlashCommand } from "../../slash-commands/builtin-registry";
import { parseSlashCommand } from "../../slash-commands/helpers/parse";
import { TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { copyToClipboard } from "../../utils/clipboard";
import { BtwHistoryPanel, btwHistorySheet } from "../../ui/overlays/panels/btw-history-panel";
import { BtwHistoryModel } from "../../ui/overlays/panels/btw-history-panel-model";
import { BtwPanel, BtwPanelState } from "../../ui/overlays/panels/btw-panel";
import {
	BtwConversationPane,
	type BtwPaneDraft,
	type BtwQueueEdit,
} from "../../ui/overlays/panels/btw-conversation-pane";
import type { OverlayHandle } from "../../ui/shell";
import { isUserPrompt } from "../../ui/transcript/messages/user-message";
import { actionKey } from "../../ui/keys/hints";
import { canonicalKeyId } from "../../config/keybindings/key-id";
import "../../ui/styles/apps/screen/look";
import { toolCallSummary } from "../view-model/overlays/agent-activity";
import { BTW_INJECT_LABEL, type BtwInjectState } from "../view-model/overlays/btw-inject";
import { projectBtwThreadNote } from "../view-model/overlays/btw-note";
import { sanitizeErrorLine } from "../view-model/chrome/error-block";
import type { AgentViewSession, AgentViewSessionManager } from "../../session/agent-session-handle";
import type { DroppedPrompt, PausedExitParticipant } from "../../session/agent-session-types";
import { cfgBtwInject, cfgDisplayToolActivity } from "../settings";
import type { NativeWorkspaceSurface } from "../native-workspace/workspace";
import { conversationPosition } from "../utils/conversation-position";
import { materializeImageChipLinks } from "../utils/ui-helpers";
import { shiftImageMarkers } from "../view-model/prompt/composer-attachments";
import { mergeQueueEntries, parseQueueShorthand, splitQueuedMessages } from "../view-model/prompt/queue-input";
import type { InteractiveModeContext } from "../types";
import { feedback } from "../view-model/chrome/status-notice";
import { type BtwNoteCommand, BtwTranscriptNotes } from "./btw-transcript-notes";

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
	readonly panel: BtwPanelState | undefined;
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
	readonly #notes: BtwTranscriptNotes;
	readonly #threadNotes: BtwTranscriptNotes;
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
			const workspace = this.#durable;
			if (!workspace) return;
			for (const thread of workspace.manager.children) this.#restoreThreadInput(workspace, thread);
			workspace.manager.prepareForPausedExit();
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
				run: (record, action) => void this.#runThreadNoteAction(record, action),
			},
			false,
		);
	}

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
		return this.#quick?.panel !== undefined || this.#visible || this.#notes.focusedId() !== undefined;
	}

	/** Whether the composer talks to a note: its drafts go to {@link submitFollowUp}. */
	isFocused(): boolean {
		return this.#notes.focusedId() !== undefined;
	}

	/** Sends a composer draft to the focused note's topic; false when no follow-up started. */
	submitFollowUp(question: string, images?: ImageContent[]): Promise<boolean> {
		const id = this.#notes.focusedId.peek();
		return id === undefined ? Promise.resolve(false) : this.startFollowUp(id, question, undefined, images);
	}

	canBranch(): boolean {
		const quick = this.#quick;
		if (quick?.panel) return isCopyable(quick.panel) && this.#canPromote(quick.workspace, quick.key);
		return this.#branchUnavailableReason() === undefined;
	}

	/** The answer lives in the inline panel, or in Tern's open history sheet. */
	#answerShown(): boolean {
		return this.#visible || (this.ctx.shell.native() && this.#historyOverlay !== undefined);
	}

	/** Whether plain `b` is currently reserved for a completed or pending branch action. */
	handlesBranchKey(): boolean {
		if (this.#quick?.panel) return this.canBranch();
		if (this.#branchInFlight) return true;
		const request = this.#activeRequest;
		if (!this.#answerShown() || !request || !isCopyable(request.panel)) return false;
		// Branch promotion rewrites the main session; focused-subagent answers stay side-only.
		return request.session === this.ctx.session && !this.ctx.focusedAgentId && request.completed !== undefined;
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
		const panel = this.#quick?.panel;
		if (panel) return !this.#copyInFlight && isCopyable(panel);
		const request = this.#activeRequest;
		return this.#visible && !this.#copyInFlight && request?.completed !== undefined && isCopyable(request.panel);
	}

	async #copyAnswer(answer: string, historyRecordId?: string, quick?: QuickAnswer): Promise<boolean> {
		if (this.#copyInFlight || !answer.trim()) return false;
		this.#copyInFlight = true;
		// Clipboard writes settle asynchronously; the user may close this panel or
		// start another /btw before they do. Confirm only the still-active surface.
		const inlineRequest = historyRecordId === undefined ? this.#activeRequest : undefined;
		try {
			await copyToClipboard(replaceTabs(answer).trim());
			this.ctx.showStatus("Copied /btw answer to clipboard", feedback.receipt);
			if (historyRecordId !== undefined) this.#historyPanel?.markCopied(historyRecordId, answer);
			else if (quick && this.#quick === quick) quick.panel?.markCopied();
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
		if (quick?.panel) return this.canCopy() && this.#copyAnswer(visibleAnswer(quick.panel), undefined, quick);
		const completed = this.#activeRequest?.completed;
		if (!completed || !this.canCopy()) return false;
		return this.#copyAnswer(completed.copyText);
	}

	async handleBranch(): Promise<boolean> {
		const quick = this.#quick;
		if (quick?.panel) return this.#promote(quick.workspace, quick.key);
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
		if (this.#quick?.panel) {
			this.#dismissQuick(true);
			return true;
		}
		if (this.#notes.focusedId.peek() !== undefined) {
			this.#notes.clearFocus();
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

	/** Takes back a dropped prompt that was an inject in flight, so the inject key retries it; returns whether it was. */
	reclaimDroppedPrompt(prompt: DroppedPrompt): boolean {
		const reclaim = this.#droppedInjects.get(prompt.text);
		if (!reclaim) return false;
		this.#droppedInjects.delete(prompt.text);
		reclaim(prompt);
		return true;
	}

	/**
	 * Steers the main session with the topic's prompt (a new turn when idle), templates unexpanded so
	 * model-written text never runs as a command. Sent once admitted; a send dropped or refused before
	 * reaching the transcript or steer queue turns back to ready (the inject key retries it), a later
	 * failure stays sent so it is never sent twice.
	 */
	async #inject(record: BtwHistoryRecord): Promise<void> {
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
			this.#notes.refresh(record.id);
			if (sent) return;
			if (reason) {
				this.#error(`Cannot inject /btw prompt: ${reason}`);
				return;
			}
			const retry = actionKey("app.btw.inject", this.ctx.keybindings);
			this.#hint(retry ? `/btw prompt not sent · ${retry} to retry` : "/btw prompt not sent");
		};
		this.#injects.set(key, "sending");
		if (session.hasPendingDeferredExtensions) {
			// `prompt()` would wait for deferred extensions before its own session-switch checks, so a
			// `/new` meanwhile could land this prompt in the new session. Wait here instead: `dispose()`
			// cancels the wait (bumping the generation), and a session move in progress drops the send.
			const generation = this.#generation;
			const sessionId = this.ctx.sessionManager.getSessionId();
			this.#awaitingExtensions.add(key);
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
		const lastUserMessage = () => session.messages.findLast(message => message.role === "user");
		const userBefore = lastUserMessage();
		const reclaim = (prompt: DroppedPrompt): void => {
			reclaimed = true;
			settle(false, prompt.reason);
		};
		this.#droppedInjects.set(text, reclaim);
		try {
			await session.prompt(text, {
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
			});
			// A drop while queueing resolves without admission: nothing was sent.
			if (!admitted && !reclaimed) settle(false);
		} catch (error) {
			if (reclaimed) return;
			const message = toError(error).message;
			// Already in the steer queue or the transcript: it was sent, so keep the mark.
			if (queued || lastUserMessage() !== userBefore) this.#error(message);
			else settle(false, message);
		} finally {
			if (this.#droppedInjects.get(text) === reclaim) this.#droppedInjects.delete(text);
		}
	}

	handleCancel(): boolean {
		const quick = this.#quick;
		if (quick?.workspace.manager.thread(quick.key)?.phase === "running") {
			this.#stopThread(quick.workspace, quick.key);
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
		for (const key of this.#awaitingExtensions) this.#injects.set(key, "ready");
		this.#awaitingExtensions.clear();
	}

	#resetLegacyView(): void {
		this.#historyOverlay?.close();
		if (!this.#quick?.panel) this.#hideInline();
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
			await this.#openingDurable?.catch(() => undefined);
			this.#cancelLegacyRequest();
			// A timeout must stop the caller before it moves/deletes the old path.
			// Keep the current view/store available until outstanding writes settle.
			await this.flush();
			if (!this.#durable) this.#threadNotes.clear();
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
			if (workspace && this.#transitionCount > 0) {
				await Promise.all(workspace.manager.children.map(thread => threadSubmissions.get(thread)?.tail));
			}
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
		if (this.#busy() || this.#answering() || (this.#durable && this.#hasDurableWork(this.#durable)))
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
					restoreUnsent: (key, input) => this.#restoreThreadDraft(workspace, key, input),
					flushEvents: () => store.flush(),
					closeEvents: () => store.close(),
					createConversation: (ref, checkpoint, sideOptions) => {
						const active = owner.model;
						const model =
							active?.provider === ref.provider && active.id === ref.id
								? active
								: owner.findModel(ref.provider, ref.id);
						if (model)
							return owner.createEphemeralConversation(btwConversationPrompt, checkpoint, model, sideOptions);
						// A restored journal is still readable and editable without a runnable model.
						const unavailable = (): never => {
							throw new Error(`BTW model is unavailable: ${ref.provider}/${ref.id}`);
						};
						if (!checkpoint || !sideOptions?.sessionManager) return unavailable();
						return new EphemeralConversation({
							sessionManager: sideOptions.sessionManager,
							sideSessionId: checkpoint.sideSessionId,
							snapshot: unavailable,
							createSession: unavailable,
						});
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
				for (const conflict of store.conflicts) this.ctx.showWarning(sanitizeErrorLine(conflict));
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
		const workspace = this.#durable;
		if (workspace && this.#owns(workspace)) {
			this.#threadNotes.sync(id => {
				const thread = workspace.manager.thread(id);
				return thread && projectBtwThreadNote(thread);
			});
		}
		const quick = this.#quick;
		const thread = quick?.workspace.manager.thread(quick.key);
		if (!quick?.panel || !thread) return;
		quick.panel.setToolActivity(this.#toolActivity(thread, false));
	}

	#toolActivity(thread: BtwThread, activeOnly: boolean): string {
		const { request } = thread;
		const messages = request
			? [...request.messages, ...(request.streamMessage ? [request.streamMessage] : [])]
			: (thread.turns.at(-1)?.intermediateMessages ?? []);
		const calls = new Map<string, string>();
		for (const message of messages) {
			if (activeOnly && message.role === "toolResult") calls.delete(message.toolCallId);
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
		return [...calls.values()].join(" · ");
	}

	closeView(): void {
		this.workspace?.close();
	}

	async #disposeDurable(): Promise<void> {
		const workspace = this.#durable;
		if (!workspace) return;
		this.#threadNotes.clear();
		this.#dismissQuick(false);
		this.closeView();
		await workspace.paneClosed;
		for (const thread of workspace.manager.children) this.#restoreThreadInput(workspace, thread);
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
			this.#notes.clearFocus();
			if (!input && !images?.length) return await this.#openDurable(workspace, this.#quick?.key);
			const { manager } = workspace;
			const previous = manager.activeKey;
			const native = this.ctx.shell.native();
			const key = this.#createThread(workspace, input, { title, showInMain: native });
			if (!key) return false;
			this.#dismissQuick(false);
			if (this.#pane && previous) manager.select(previous);
			const panel = native ? undefined : new BtwPanelState(title);
			const quick: QuickAnswer = { workspace, key, panel };
			this.#quick = quick;
			this.#hideInline();
			if (panel) {
				this.ctx.shell.dock.slot("btw").set(() =>
					BtwPanel({
						question: input,
						state: panel,
						canFollowUp: () => false,
						canBranch: () => this.canBranch(),
						onOpenThread: () => void this.handleOpenThread(),
						onClose: () => this.handleEscape(),
						onCancel: () => this.handleEscape(),
						onCopy: () => void this.handleCopy(),
						onBranch: () => void this.handleBranch(),
					}),
				);
			}
			this.ctx.terminalActivity.set(quick, "working");
			const turn = manager.prompt(
				key,
				input,
				panel ? delta => panel.appendText(delta) : undefined,
				undefined,
				images,
			);
			if (native) {
				const record = projectBtwThreadNote(manager.thread(key)!);
				if (record) this.#threadNotes.show(record, true);
			}
			void turn
				.then(
					result => {
						if (!result) return;
						panel?.setAnswer(result.replyText);
						panel?.markComplete();
						if (this.#quick === quick || (manager.activeKey === key && this.#pane)) manager.markRead(key);
					},
					error => {
						if (manager.thread(key)?.phase === "error") panel?.markError(toError(error).message);
						else panel?.markAborted();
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
		return this.#quick?.panel !== undefined && !this.#branchInFlight;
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
		if (quick.panel) {
			quick.panel.close();
			this.ctx.shell.dock.slot("btw").clear();
		}
	}

	async #openDurable(workspace: DurableWorkspace, key?: string): Promise<boolean> {
		if (!this.workspace || !this.#owns(workspace)) return false;
		const { manager } = workspace;
		try {
			await workspace.paneClosed;
			if (!this.#owns(workspace)) return false;
			if (key && !manager.select(key)) return false;
			const opened = await this.workspace.open(
				(close, rows, columns, nativeSupports, writeRaw, setTitle, isPaneFocused) => {
					if (key === undefined) this.#createThread(workspace, "", { reuseBlank: true });
					const pane = new BtwConversationPane({
						cwd: workspace.owner.sessionManager.getCwd(),
						rows,
						columns,
						writeRaw,
						settings: workspace.owner.settings,
						mainSession: workspace.owner,
						setTitle,
						isPaneFocused,
						nativeSupports,
						editInTerminal: nativeSupports ? undefined : this.workspace?.editInTerminal,
						ansiWorkspace: nativeSupports ? undefined : this.ctx.shell.host?.ansiWorkspace,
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
							const reply = manager.thread(key)?.copyText;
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
				},
			);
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
		options?: { title?: string; reuseBlank?: boolean; showInMain?: boolean },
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
		return workspace.manager.createChild(input, leafId, { provider: model.provider, id: model.id }, options);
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
		// Until admission, input is in neither the session queue nor its journal.
		const preparing = agentPauseGate.registerParticipant();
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
				preparing.dispose();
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
		if (this.#durable !== workspace || !thread) return;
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
		this.#restoreThreadInput(workspace, thread);
		void workspace.manager.abort(key).catch(error => this.ctx.showError(sanitizeErrorLine(error)));
	}

	#restoreThreadInput(workspace: DurableWorkspace, thread: BtwThread): void {
		const { key } = thread;
		const session = thread.conversation.session;
		if (session?.isStreaming) {
			const held = sessionCommandQueue(session).takeForRestore();
			const entries = queueEntriesForDraft(session.clearQueue({ forInterrupt: true }), held);
			if (entries.length) this.#restoreThreadDraft(workspace, key, mergeQueueEntries(entries, 0));
			this.#refreshDurable();
		} else if (session) {
			this.#restoreThreadQueue(workspace, key, session);
		}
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
				if (queue.drainingMessage === edit.message) return;
				const entries = takeHeldForEdit(queue.messages, edit.message);
				if (!entries.length) return;
				this.#restoreThreadDraft(workspace, key, mergeQueueEntries(entries, 0));
				break;
			}
			case "compact":
				if (queue.request !== edit.request) return;
				this.#restoreThreadQueue(workspace, key, session);
				return;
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
		const approved = await this.#pane?.approve(thread, summary, signal);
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
				(threadSubmissions.get(thread)?.pending ?? 0) > 0 ||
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
		if (quick?.key === key) quick.panel?.markBranching();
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
			if (quick?.key === key && this.#quick === quick) quick.panel?.markComplete();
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
		if (this.#busy()) return this.#hint("A /btw action is in progress. Please wait.");
		const viewSession = this.ctx.focusedAgentId ? this.ctx.viewSession : this.ctx.session;
		const sessionId = this.#sessionManager.getSessionId();
		const active = this.#activeRequest;
		if (active && isRunning(active.record)) {
			if (active.session !== viewSession) {
				// Opening this view's store would dispose (cancel) the other view's live question.
				return this.#hint(
					"A /btw question is still running in another session view. Wait for it or cancel it first.",
				);
			}
			if ((trimmedQuestion || images?.length) && active.sessionId === sessionId)
				return this.#hint("A /btw question is still running. Open /btw to view it or cancel it first.");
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
				return this.#hint("This side conversation is unavailable or still running.");
			if (!viewSession.model) return this.#error("No active model available for /btw.");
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
				injectEnabled: this.#injectEnabled(),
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
			if (native) this.#notes.show(request.record, !previous);
			this.ctx.terminalActivity.set(request, "working");
			void this.#runRequest(request);
			return true;
		} catch (error) {
			return this.#error(`Cannot open /btw history: ${toError(error).message}`);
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
			onClose: () => this.#historyOverlay?.close(),
			onCopy: record => {
				const answer = getBtwCopyText(record);
				if (answer !== undefined) void this.#copyAnswer(answer, record.id);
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
	}

	#publish(request: BtwRequest): void {
		this.#refreshHistory();
		this.#notes.update(request.record);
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
					if (!this.#isActiveRequest(request)) return;
					if (this.#visible) request.panel.appendText(delta);
					this.#publish(request);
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
			if (!isRunning(request.record)) return;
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
					const folded = this.#notes.isFolded(request.record.id);
					if (folded === undefined) this.ctx.showStatus("/btw answer ready · /btw to read it", feedback.hint);
					else if (folded) this.ctx.showStatus("/btw answer ready", feedback.hint);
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

	#runNoteAction(record: BtwHistoryRecord, action: BtwNoteCommand): void {
		switch (action) {
			case "btw-copy": {
				const answer = getBtwCopyText(record);
				if (answer !== undefined) void this.#copyAnswer(answer);
				return;
			}
			case "btw-inject":
				if (this.#canSend(record)) void this.#inject(record);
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
				if (answer !== undefined) await this.#copyAnswer(answer, record.id);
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
		await Promise.all([this.#placeLegacyNotes(), this.#placeThreadNotes()]);
	}

	async #placeLegacyNotes(): Promise<void> {
		if (this.#store && this.#storeKey === this.#viewStoreKey()) {
			this.#notes.place(this.#historyRecords(this.#store), this.#sessionManager.getBranch());
			return;
		}
		if (this.#answering() || this.#starting || this.#transitionCount > 0) return;
		const sessionId = this.#sessionManager.getSessionId();
		try {
			const store = await this.#loadHistory();
			if (store === this.#store && sessionId === this.#sessionManager.getSessionId()) {
				this.#notes.place(this.#historyRecords(store), this.#sessionManager.getBranch());
			}
		} catch (error) {
			logger.warn("BTW notes not restored", { error: toError(error).message });
		}
	}

	/** The request is current and its own session is still loaded, whichever view is on screen. */
	#isActiveRequest(request: BtwRequest): boolean {
		return this.#activeRequest === request && request.sessionId === request.sessionManager.getSessionId();
	}
}
