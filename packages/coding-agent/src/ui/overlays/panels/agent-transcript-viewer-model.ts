/**
 * State of the Agent Hub transcript viewer: a parked subagent's, an
 * advisor's or a collab guest's transcript (no live in-view session).
 *
 * Local transcripts tail append-only growth: an unchanged file identity and
 * matching sentinel windows mean only new JSONL is parsed and appended; a
 * rewrite, truncation or rotation reloads the whole file. Remote (collab
 * guest) transcripts read the host's byte-capped increments. The message
 * draft revives a parked agent (or steers a live one) on send; advisors are
 * read-only.
 */
import type * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getPreservedArchive } from "@oh-my-pi/snapcompact";
import type { CustomMessageContent } from "../../../session/messages";
import {
	IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
	type IdleCompactionMarkerInfo,
	isIdleCompactionMarkerInfo,
} from "../../../session/compaction/labels";
import type { CompactionSummary } from "../../transcript/messages/summaries";
import { type Accessor, batch, computed, type Signal, signal, untrack } from "@oh-my-pi/pi-tui";
import { formatDuration, logger } from "@oh-my-pi/pi-utils";
import type { TranscriptFileIdentity } from "@oh-my-pi/pi-wire";
import { legacyTextToRichText, richTextToPlainCopy } from "../../../atoms";
import type { Settings } from "../../../config/settings";
import { resolveMarkdownLinkHrefs } from "../../../internal-urls/hyperlink-targets";
import { extractUriScheme } from "../../../internal-urls";
import type { AgentHubRemote } from "../../../modes/view-model/overlays/agent-hub";
import type { SecretObfuscator } from "../../../secrets/obfuscator";
import type { SentPrompt } from "../../transcript/messages/user-message";
import type {
	AgentTranscriptEntry,
	AgentTranscriptSource,
} from "../../../modes/view-model/overlays/agent-transcript-viewer";
import type { ExtensionRunner } from "../../../extensibility/extensions/runner";
import type { AgentHubSession } from "../../../registry/agent-hub-types";
import { type TurnUsageSummary, TurnUsageTally } from "../../../modes/view-model/overlays/usage-row";
import {
	customMessageEntryMessage,
	imageContent,
	type SessionMessageEntryLike,
	userMessageDisplayText,
} from "../../../session/transcript/transcript-entry";
import { fileChangeCalls } from "../../../session/transcript/file-change-calls";
import { type JobResultData, jobResultOf } from "../../../session/transcript/tool-execution";
import {
	parentIrcForDisplay,
	sameAssistantTurn,
	splitAssistantMessageToolTimeline,
} from "../../../session/transcript/transcript-render-helpers";
import { type LinkTargetHost, refreshAssistantMessageLinkTargets } from "../../../session/transcript/link-targets";
import { SideToolCalls } from "../../transcript/side-tool-calls";
import { fileChangeToolCall, type ToolCall, type ToolCallOptions } from "../../transcript/tool-block";
import type { LineValue } from "./common";
import { type AgentViewSession, isLocalAgentSession } from "../../../session/agent-session-handle";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { sendOperatorMessage } from "../../../registry/agent-chat";

export type ViewerAgentStatus = "running" | "idle" | "parked" | "aborted";

/** An entry the viewer replays: a message, a compaction, or a backgrounded call's final job frame ({@link jobResultOf}). */
type ViewerEntry =
	| Extract<AgentTranscriptEntry, { type: "message" | "compaction" }>
	| { readonly type: "jobResult"; readonly at: number; readonly data: JobResultData };

/** The registry entry the viewer reads. */
export interface ViewerAgentRef {
	readonly kind: string;
	readonly status: ViewerAgentStatus;
	readonly parentId?: string;
	readonly sessionFile?: string | null;
	readonly session?: Pick<AgentHubSession, "getSessionStats"> | null;
}

/**
 * The session's handlers of transcript controls (a prompt's copy and edit,
 * a reply's copy, a turn's hold menu). The viewer's blocks run the same ones
 * as the session's own transcript.
 */
export interface ViewerTranscriptActions {
	/** A prompt bubble's control or hold-menu entry (`copy-message`, `edit-turn`, `rewind-turn`, …). */
	prompt(act: string, prompt: SentPrompt): void;
	/** A reply's control or hold-menu entry (`copy-answer`, `retry-turn`, …). */
	reply(act: string, message: AssistantMessage, copyText?: string): void;
	/** A restricted view may offer only copy and retry, without any Main turn operations. */
	allowAction?(act: string, message?: AssistantMessage): boolean;
}

/** The progress snapshot behind the stats row. */
export interface ViewerProgress {
	readonly contextTokens?: number;
	readonly contextWindow?: number;
	readonly durationMs: number;
	readonly toolCount: number;
	readonly cost: number;
}

export interface AgentTranscriptViewerDeps {
	readonly agentId: string;
	readonly transcript: AgentTranscriptSource;
	readonly registry: { get(id: string): ViewerAgentRef | undefined };
	/** Independent panes can follow the active branch and uncommitted reply of a live agent. */
	readonly liveSession?: () => AgentViewSession | undefined;
	/** Collab guest: the host serves the transcript. */
	readonly remote?: AgentHubRemote;
	/** Progress snapshot source for the stats row. */
	readonly observers?: {
		getSession(id: string):
			| {
					/** `"active"` while the agent runs; its elapsed time then advances from {@link progressAt}. */
					readonly status?: string;
					readonly progress?: ViewerProgress;
					/** `Date.now()` when {@link progress} arrived; its `durationMs` was current then. */
					readonly progressAt?: number;
			  }
			| undefined;
	};
	/** Revive+prompt path of messageable local agents (lazy). */
	readonly lifecycle?: () => {
		ensureLive(
			id: string,
		): Promise<{ prompt(text: string, options: { streamingBehavior: "steer" }): Promise<unknown> }>;
	};
	/** Terminal rows (the viewer fills the screen). */
	readonly terminalRows: () => number;
	/** Keys that toggle tool and thinking expansion (`ctrl+o`). */
	readonly expandKeys: readonly string[];
	/** Keys that close the whole hub. */
	readonly hubKeys: readonly string[];
	/** Close this viewer (back to the hub). */
	readonly onClose: () => void;
	/** Close the viewer and the hub. */
	readonly onHubClose: () => void;
	/** Re-read interval (ms); default 250. */
	readonly pollMs?: number;
	/** Entry to start the terminal view at (opened from an activity row). */
	readonly initialEntryId?: string;
	/** Transcript controls; blocks only show them with a handler. */
	readonly actions?: ViewerTranscriptActions;
	/** Local view secret identities, when the registry can supply them. */
	readonly obfuscator?: () => SecretObfuscator | undefined;
	/** The terminal's clock (`hour12`) prompt times follow; the locale default when undefined. */
	readonly hour12?: Accessor<boolean | undefined>;
	/** Opens the inspector of a bash card's command. */
	readonly inspectShell?: ToolCallOptions["inspectShell"];
	/**
	 * Settings the agent ran under (a subagent reads `edit.*` through to its parent's). Each
	 * reply's `edit` calls parse in the mode they select for the model that wrote it; without
	 * them a hashline, sloppy or magic call shows no target path.
	 */
	readonly settings?: Settings;
}

interface ViewerAssistant {
	readonly message: AssistantMessage;
	readonly actionMessage?: AssistantMessage;
	readonly contentOffset?: number;
	readonly usage?: TurnUsageSummary;
	readonly recorded: boolean;
	readonly transient: boolean;
}

/** One block of the transcript. */
export type ViewerBlock =
	| (SentPrompt & {
			readonly kind: "user";
			readonly id: string;
			readonly synthetic: boolean;
			readonly liveSteered: boolean;
	  })
	| {
			readonly kind: "parentIrc";
			readonly id: string;
			readonly parentIrc: { readonly from: string; readonly body: string };
			readonly timestamp: number;
	  }
	| {
			readonly kind: "assistant";
			id: string;
			readonly view: Signal<ViewerAssistant>;
	  }
	| { readonly kind: "tool"; readonly id: string; readonly call: ToolCall }
	| { readonly kind: "message"; readonly id: string; readonly message: AgentMessage }
	| (CompactionSummary & { readonly kind: "compaction"; readonly id: string; readonly frameCount: number })
	| { readonly kind: "handoff"; readonly id: string; readonly content: CustomMessageContent }
	| { readonly kind: "compactionMarker"; readonly id: string; readonly info: IdleCompactionMarkerInfo }
	| { readonly kind: "branch"; readonly id: string; readonly summary: string };

/** Keep the divider metadata, not the archive frames and provider payloads of each pass. */
function compactionBlock(id: string, message: CompactionSummary, frameCount: number): ViewerBlock {
	const { summary, method, tokensBefore, tokensAfter, warning } = message;
	return { kind: "compaction", id, summary, method, tokensBefore, tokensAfter, warning, frameCount };
}

const POLL_MS = 250;
/** Every Nth idle poll re-reads the sentinels (rewrites that keep size and mtime). */
const SENTINEL_CHECK_EVERY = 5;
const SENTINEL_BYTES = 4096;
const STREAM_LOAD_THRESHOLD_BYTES = 2 * 1024 * 1024;
const STREAM_ENTRIES_PER_BATCH = 128;

interface Sentinel {
	readonly offset: number;
	readonly bytes: Buffer;
}

interface LocalSource {
	readonly path: string;
	readonly dev: number;
	readonly ino: number;
}

interface LocalState extends LocalSource {
	readonly size: number;
	readonly mtimeMs: number;
	/** Bytes after the last complete line. */
	readonly pending: Buffer;
	readonly sentinels: readonly Sentinel[];
}

interface ViewerLinks {
	readonly owner: AgentViewSession | string;
	readonly cwd: string;
	readonly host: LinkTargetHost;
	readonly pending: Set<AssistantMessage>;
	running: boolean;
}

function readRange(source: AgentTranscriptSource["fs"], file: string, offset: number, length: number): Buffer {
	const buffer = Buffer.alloc(Math.max(0, length));
	if (length <= 0) return buffer;
	const fd = source.openSync(file, "r");
	try {
		let read = 0;
		while (read < length) {
			const n = source.readSync(fd, buffer, read, length - read, offset + read);
			if (n <= 0) break;
			read += n;
		}
		return read === length ? buffer : buffer.subarray(0, read);
	} finally {
		source.closeSync(fd);
	}
}

/** The head and tail windows of the first `size` bytes. */
function sentinelWindows(size: number): number[] {
	if (size <= 0) return [];
	const tail = Math.max(0, size - SENTINEL_BYTES);
	return tail === 0 ? [0] : [0, tail];
}

function splitLocalBytes(data: Buffer): { complete: string; pending: Buffer } {
	const end = data.lastIndexOf(0x0a) + 1;
	return { complete: data.toString("utf-8", 0, end), pending: Buffer.from(data.subarray(end)) };
}

/** Complete JSONL lines of `text` and the partial line after them. */
function splitComplete(text: string): { complete: string; pending: string } {
	const at = text.lastIndexOf("\n");
	return at < 0 ? { complete: "", pending: text } : { complete: text.slice(0, at + 1), pending: text.slice(at + 1) };
}

export class AgentTranscriptViewerModel {
	/** Bumped on every change either face shows. */
	readonly rev = signal(0);
	readonly blocks = signal<readonly ViewerBlock[]>([]);
	readonly live = signal<AgentViewSession | undefined>(undefined);
	readonly cwd = signal<string | undefined>(undefined);
	readonly linkTargets = signal<ReadonlyMap<string, string>>(new Map());
	#streamMessage: AssistantMessage | undefined;
	readonly #streamBlocks = signal<readonly ViewerBlock[]>([], {
		equals: (left, right) => left.length === right.length && left.every((row, index) => row === right[index]),
	});
	readonly presentedBlocks = computed(() => {
		const saved = this.blocks();
		const tail = this.#streamBlocks();
		return tail.length > 0 ? [...saved, ...tail] : saved;
	});
	/** Tools and thinking expanded (Ctrl+O). */
	readonly expanded = signal(false);
	/** `undefined` uses the existing viewer-wide expansion; `null` means no ANSI replay is visible. */
	readonly #replayAnchor = signal<string | null | undefined>(undefined);
	readonly runner = signal<ExtensionRunner | undefined>(undefined);
	readonly settings = signal<Settings | undefined>(undefined);
	readonly tools: SideToolCalls;
	/** Model of the transcript (first assistant reply, else the last model change). */
	model: string | undefined;
	/** Send failure shown above the draft. */
	notice: string | undefined;
	draft: LineValue = { text: "", cursor: 0 };
	/** Terminal body scroll (logical rows) and whether it sticks to the end. */
	scroll = 0;
	followTail = true;
	/** Entry the next terminal paint scrolls to, once. */
	revealEntry: string | undefined;
	/** Body geometry of the last terminal paint. */
	bodyRows = 0;
	bodyHeight = 1;

	remoteError = "";
	remoteUnavailable = false;
	hasRemoteData = false;
	#remoteBytes = 0;
	#remoteInFlight = false;
	#remoteToken = 0;
	/** The host file of the last remote read, sent back with the next one. */
	#remoteFile: TranscriptFileIdentity | undefined;

	#local: LocalState | undefined;
	#links: ViewerLinks | undefined;
	#live:
		| {
				session: AgentViewSession;
				leaf: string | null;
				count: number;
				streaming: boolean;
				messages: readonly AgentMessage[];
		  }
		| undefined;
	#refreshQueued = false;
	#localUnavailable = "";
	#loading: LocalSource | undefined;
	#localReadError: { source: LocalSource; message: string } | undefined;
	#idlePolls = 0;
	#settledJobs = new Set<string>();
	#tally = new TurnUsageTally();
	#turnStartedAt: number | undefined;
	#poll: NodeJS.Timeout | undefined;
	#disposed = false;
	/** The registry entry and progress last shown. */
	#meta: string;

	constructor(readonly deps: AgentTranscriptViewerDeps) {
		this.settings.set(deps.settings);
		this.tools = new SideToolCalls({
			settings: deps.settings,
			inspectShell: deps.inspectShell,
			obfuscator: deps.obfuscator,
			expanded: this.expanded,
			onSessionChange: () => {
				if (this.#refreshQueued) return;
				this.#refreshQueued = true;
				queueMicrotask(() => {
					this.#refreshQueued = false;
					this.#refresh(false);
				});
			},
		});
		this.revealEntry = deps.initialEntryId;
		this.#meta = this.#metaSignature();
		this.#refresh(false);
		this.#poll = setInterval(() => this.poll(), deps.pollMs ?? POLL_MS);
		this.#poll.unref?.();
	}

	/** Re-read the transcript, and show registry or progress changes. */
	poll(): void {
		this.#refresh(true);
		const meta = this.#metaSignature();
		if (meta === this.#meta) return;
		this.#meta = meta;
		this.touch();
	}

	#metaSignature(): string {
		const ref = this.ref();
		// Workspace panes have their own status line.
		const progress = this.deps.observers ? this.progress() : undefined;
		// A running agent's time advances every poll: compare it as the stats row shows it, so the row redraws only when that text changes.
		const shown = progress && { ...progress, durationMs: formatDuration(progress.durationMs) };
		return JSON.stringify([ref?.status, ref?.kind, ref?.parentId, ref?.sessionFile, shown]);
	}

	touch(): void {
		this.rev.set(untrack(this.rev) + 1);
	}

	ref(): ViewerAgentRef | undefined {
		return this.deps.registry.get(this.deps.agentId);
	}

	/** Advisors are read-only; every other agent revives on send. */
	get sendable(): boolean {
		const ref = this.ref();
		if (!ref || ref.kind === "advisor") return false;
		return Boolean(this.deps.remote || this.deps.lifecycle);
	}

	/** The latest progress; a running agent's elapsed time advances from the snapshot's arrival, as snapshots that would only advance the clock are not sent. */
	progress(): ViewerProgress | undefined {
		const observed = this.deps.observers?.getSession(this.deps.agentId);
		const progress = observed?.progress;
		const elapsed =
			progress && observed.status === "active" && observed.progressAt !== undefined
				? progress.durationMs + Math.max(0, Date.now() - observed.progressAt)
				: progress?.durationMs;
		const session = this.deps.liveSession?.() ?? this.ref()?.session;
		if (session && !this.deps.remote) {
			const stats = session.getSessionStats();
			return {
				contextTokens: stats.contextUsage?.tokens,
				contextWindow: stats.contextUsage?.contextWindow,
				toolCount: stats.toolCalls,
				cost: stats.cost,
				durationMs: elapsed ?? 0,
			};
		}
		return progress && elapsed !== progress.durationMs && elapsed !== undefined
			? { ...progress, durationMs: elapsed }
			: progress;
	}

	/** What the body says while there are no messages. */
	placeholder(): string {
		if (this.deps.remote) {
			if (this.remoteError) return this.remoteError;
			if (this.remoteUnavailable) return "Transcript lives on the host — not available.";
			return this.hasRemoteData ? "No messages yet." : "Loading transcript from host…";
		}
		if (this.live.peek()) return "No messages yet.";
		if (this.#localReadError) return this.#localReadError.message;
		if (this.#loading) return "Loading transcript…";
		if (this.#localUnavailable === "missing") return "This agent’s session file is missing or unreadable.";
		return this.ref()?.sessionFile ? "No messages yet." : "No session file available yet.";
	}

	/** The error shown above the draft: a send failure, else a read error under shown messages. */
	shownNotice(): string | undefined {
		const readError = this.remoteError || this.#localReadError?.message;
		return this.notice ?? (untrack(this.blocks).length > 0 ? readError : undefined);
	}

	dispose(): void {
		this.#disposed = true;
		this.#retireRows();
		this.tools.dispose();
		this.#stopPolling();
		this.#remoteToken++;
	}

	/** Unlist rows before retiring their standalone file-change cards or the shared tool calls. */
	#retireRows(): void {
		const rows = untrack(this.blocks);
		this.blocks.set([]);
		for (const row of rows) {
			if (row.kind === "tool" && untrack(() => this.tools.get(row.id)) !== row.call) row.call.dispose();
		}
	}

	#stopPolling(): void {
		clearInterval(this.#poll);
		this.#poll = undefined;
	}

	// ─── Loading ──────────────────────────────────────────────────────────

	#refresh(allowAsync: boolean): void {
		if (this.#disposed) return;
		if (this.deps.remote) {
			this.#fetchRemote();
			return;
		}
		const live = this.deps.liveSession?.();
		if (live) {
			this.#loading = undefined;
			this.#localReadError = undefined;
			this.#refreshLive(live);
			return;
		}
		if (this.#live) {
			batch(() => {
				this.#live = undefined;
				this.live.set(undefined);
				this.#bindLinks(undefined, undefined);
				this.#local = undefined;
				this.#retireRows();
				this.tools.bind(undefined);
				this.runner.set(undefined);
				this.settings.set(this.deps.settings);
				this.#streamMessage = undefined;
				this.#streamBlocks.set([]);
				this.#rebuild([]);
			});
		}
		const file = this.ref()?.sessionFile;
		if (!file) {
			this.#clearLocal("none");
			return;
		}
		let stat: fs.Stats;
		try {
			stat = this.deps.transcript.fs.statSync(file);
		} catch {
			this.#clearLocal("missing");
			return;
		}
		const failed = this.#localReadError?.source;
		if (failed && (failed.path !== file || failed.dev !== stat.dev || failed.ino !== stat.ino)) {
			this.#localReadError = undefined;
			this.touch();
		}
		const loading = this.#loading;
		if (loading?.path === file && loading.dev === stat.dev && loading.ino === stat.ino) return;
		this.#loading = undefined;
		const state = this.#local;
		if (state && state.path === file && state.dev === stat.dev && state.ino === stat.ino) {
			if (stat.size === state.size && stat.mtimeMs === state.mtimeMs) {
				if (++this.#idlePolls < SENTINEL_CHECK_EVERY) return;
				this.#idlePolls = 0;
				if (!this.#sentinelsHold(file, state)) this.#loadFull(file, stat, allowAsync);
				return;
			}
			if (stat.size > state.size && this.#sentinelsHold(file, state)) {
				this.#appendLocal(file, stat, state, allowAsync);
				return;
			}
		}
		this.#loadFull(file, stat, allowAsync);
	}

	#refreshLive(session: AgentViewSession): void {
		batch(() => {
			if (this.#live?.session !== session) this.#retireRows();
			this.live.set(session);
			const cwd = session.sessionManager.getCwd();
			const linksChanged = this.#bindLinks(session, cwd);
			this.tools.bind(session);
			this.runner.set(isLocalAgentSession(session) ? session.extensionRunner : undefined);
			this.settings.set(session.settings);
			const leaf = session.sessionManager.getLeafId();
			const count = session.messages.length;
			const streaming = session.isStreaming;
			const old = this.#live;
			if (old?.session !== session) {
				this.#streamMessage = undefined;
				this.#streamBlocks.set([]);
			}
			if (
				linksChanged ||
				!(old?.session === session && old.leaf === leaf && old.count === count && old.streaming === streaming)
			) {
				const messages = session.buildTranscriptSessionContext({
					collapseCompactedHistory: true,
					keepInFlightToolCalls: true,
				}).messages;
				const previous = old?.session === session ? old.messages : [];
				const extendsBranch =
					!linksChanged &&
					previous.length > 0 &&
					previous.length <= messages.length &&
					previous.every((message, index) => message === messages[index]);
				const start = extendsBranch ? previous.length : 0;
				const entries: ViewerEntry[] = messages.slice(start).map((message, index): SessionMessageEntryLike => ({
					type: "message",
					id: `live:${start + index}`,
					parentId: null,
					timestamp: "",
					message,
				}));
				for (const entry of session.sessionManager.getBranch()) {
					const data = jobResultOf(entry);
					if (data && (!extendsBranch || !this.#settledJobs.has(data.toolCallId))) {
						entries.push({ type: "jobResult", at: Date.parse(entry.timestamp), data });
					}
				}
				this.#live = { session, leaf, count, streaming, messages };
				this.model = session.model?.id;
				if (extendsBranch) this.#append(entries);
				else this.#rebuild(entries);
			}
			const stream = this.tools.stream(session.agent.state.streamMessage, this.#live?.messages ?? []);
			this.tools.syncExecution();
			const previous = this.#streamMessage;
			if (stream && (linksChanged || stream !== previous)) {
				this.#links?.pending.add(stream);
				this.#resolveLinks();
			}
			if (stream && stream !== previous) {
				const reuse = previous && sameAssistantTurn(previous, stream) ? this.#streamBlocks.peek() : [];
				this.#streamBlocks.set(this.#replyBlocks(stream, "stream", false, reuse));
			} else if (!stream && previous) {
				this.#streamBlocks.set([]);
			}
			this.#streamMessage = stream;
		});
	}

	#clearLocal(reason: string): void {
		this.#loading = undefined;
		if (!this.#local && !this.#localReadError && this.#localUnavailable === reason && this.blocks.peek().length === 0)
			return;
		this.#localReadError = undefined;
		this.#local = undefined;
		this.#bindLinks(undefined, undefined);
		this.#localUnavailable = reason;
		this.model = undefined;
		this.#rebuild([]);
	}

	#sentinelsHold(file: string, state: LocalState): boolean {
		try {
			return state.sentinels.every(sentinel =>
				readRange(this.deps.transcript.fs, file, sentinel.offset, sentinel.bytes.byteLength).equals(sentinel.bytes),
			);
		} catch {
			return false;
		}
	}

	#loadFull(file: string, stat: fs.Stats, allowAsync: boolean): void {
		if (allowAsync || stat.size >= STREAM_LOAD_THRESHOLD_BYTES) {
			void this.#loadFullAsync(file, stat);
			return;
		}
		try {
			this.#applyFull(file, stat, this.deps.transcript.fs.readFileSync(file));
		} catch (error) {
			this.#recordLocalReadFailure({ path: file, dev: stat.dev, ino: stat.ino }, error);
			this.touch();
		}
	}

	#recordLocalReadFailure(source: LocalSource, error: unknown): void {
		const detail = error instanceof Error ? error.message : String(error);
		logger.debug("transcript viewer: read failed", { error: detail });
		this.#localReadError = { source, message: `Could not read transcript: ${detail}` };
	}

	async #loadFullAsync(file: string, stat: fs.Stats): Promise<void> {
		const loading = { path: file, dev: stat.dev, ino: stat.ino };
		this.#loading = loading;
		const active = () =>
			this.#loading === loading && !this.#disposed && !this.deps.liveSession?.() && this.ref()?.sessionFile === file;
		const incremental = this.blocks.peek().length === 0;
		const entries: AgentTranscriptEntry[] = [];
		let pending = Buffer.alloc(0);
		let size = 0;
		try {
			await this.deps.transcript.visitEntries(
				file,
				entry => {
					entries.push(entry);
					if (!incremental || entries.length < STREAM_ENTRIES_PER_BATCH) return;
					this.#applyLocalEntries(file, entries, false);
					entries.length = 0;
				},
				{
					maxBytes: stat.size,
					yieldEveryEntries: STREAM_ENTRIES_PER_BATCH,
					shouldContinue: active,
					throwIfMissing: true,
					onBytesConsumed: bytes => (size += bytes),
					onTrailingPartial: bytes => (pending = Buffer.from(bytes)),
				},
			);
			if (!active()) return;
			const after = this.deps.transcript.fs.statSync(file);
			if (after.dev !== stat.dev || after.ino !== stat.ino || after.size < size) return;
			this.#local = {
				...loading,
				size,
				mtimeMs: stat.mtimeMs,
				pending,
				sentinels: this.#readSentinels(file, size),
			};
			this.#localUnavailable = "";
			this.#localReadError = undefined;
			this.#applyLocalEntries(file, entries, !incremental);
		} catch (error) {
			if (active()) this.#recordLocalReadFailure(loading, error);
		} finally {
			if (this.#loading === loading) {
				this.#loading = undefined;
				if (!this.#disposed) this.touch();
			}
		}
	}

	#readSentinels(file: string, size: number): Sentinel[] {
		return sentinelWindows(size).map(offset => ({
			offset,
			bytes: readRange(this.deps.transcript.fs, file, offset, Math.min(SENTINEL_BYTES, size - offset)),
		}));
	}

	#applyFull(file: string, stat: fs.Stats, data: Buffer): void {
		// Identity and mtime after the read: the file may have grown since the stat.
		let after = stat;
		try {
			after = this.deps.transcript.fs.statSync(file);
		} catch {}
		const { complete, pending } = splitLocalBytes(data);
		this.#localUnavailable = "";
		this.#localReadError = undefined;
		this.#local = {
			path: file,
			dev: after.dev,
			ino: after.ino,
			size: data.byteLength,
			mtimeMs: after.mtimeMs,
			pending,
			sentinels: sentinelWindows(data.byteLength).map(offset => ({
				offset,
				bytes: Buffer.from(data.subarray(offset, offset + SENTINEL_BYTES)),
			})),
		};
		this.#applyLocalEntries(file, this.deps.transcript.parseEntries(complete), true);
	}

	#applyLocalEntries(file: string, entries: readonly AgentTranscriptEntry[], replace: boolean): void {
		const header = entries.find(entry => entry.type === "session");
		batch(() => {
			if (replace) {
				this.model = undefined;
				this.#bindLinks(file, header?.cwd);
				this.#rebuild(this.#messages(entries));
			} else {
				if (header) this.#bindLinks(file, header.cwd);
				const previousModel = this.model;
				const messages = this.#messages(entries);
				if (messages.length > 0) this.#append(messages);
				else if (this.model !== previousModel) this.touch();
			}
		});
	}

	#appendLocal(file: string, stat: fs.Stats, state: LocalState, allowAsync: boolean): void {
		let chunk: Buffer;
		let sentinels: Sentinel[];
		try {
			chunk = readRange(this.deps.transcript.fs, file, state.size, stat.size - state.size);
			sentinels = this.#readSentinels(file, state.size + chunk.byteLength);
		} catch (error) {
			logger.debug("transcript viewer: tail read failed", { error: String(error) });
			this.#loadFull(file, stat, allowAsync);
			return;
		}
		const { complete, pending } = splitLocalBytes(Buffer.concat([state.pending, chunk]));
		this.#local = { ...state, size: state.size + chunk.byteLength, mtimeMs: stat.mtimeMs, pending, sentinels };
		const hadReadError = this.#localReadError !== undefined;
		this.#localReadError = undefined;
		if (complete) this.#applyLocalEntries(file, this.deps.transcript.parseEntries(complete), false);
		if (hadReadError) this.touch();
	}

	#fetchRemote(): void {
		const remote = this.deps.remote;
		if (!remote || this.#remoteInFlight) return;
		const from = this.#remoteBytes;
		const token = ++this.#remoteToken;
		this.#remoteInFlight = true;
		// `from` is 0 or the end of a whole record parsed: the host starts the viewer over when a rewrite moved it,
		// or replaced the file `#remoteFile` names.
		remote
			.readTranscript(this.deps.agentId, from, { atRecordStart: true, file: this.#remoteFile })
			.then(result => {
				if (token !== this.#remoteToken || this.#disposed) return;
				this.#remoteInFlight = false;
				if (!result) {
					if (!this.hasRemoteData && !this.remoteUnavailable) {
						this.remoteUnavailable = true;
						this.touch();
					}
					return;
				}
				if (result.error) {
					this.remoteError = result.error;
					this.hasRemoteData = true;
					this.remoteUnavailable = false;
					this.#stopPolling();
					this.touch();
					return;
				}
				if (result.newSize < from) {
					// The host's transcript rotated or was rewritten: start over.
					this.#remoteBytes = 0;
					this.#remoteFile = undefined;
					this.remoteError = "";
					this.hasRemoteData = false;
					this.model = undefined;
					this.#rebuild([]);
					this.#fetchRemote();
					return;
				}
				this.remoteUnavailable = false;
				this.remoteError = "";
				this.hasRemoteData = true;
				const { complete } = splitComplete(result.text);
				this.#remoteBytes = from + Buffer.byteLength(complete, "utf-8");
				this.#remoteFile = result.file;
				const parsed = complete ? this.#messages(this.deps.transcript.parseEntries(complete)) : [];
				if (parsed.length > 0) this.#append(parsed);
				else this.touch();
			})
			.catch((error: unknown) => {
				if (token === this.#remoteToken) this.#remoteInFlight = false;
				logger.warn("transcript viewer: remote fetch failed", { id: this.deps.agentId, error: String(error) });
			});
	}

	/** Messages, compactions and recorded job frames, noting the model (the first reply's, a model change's). */
	#messages(entries: readonly AgentTranscriptEntry[]): ViewerEntry[] {
		const messages: ViewerEntry[] = [];
		for (const entry of entries) {
			if (entry.type === "message") {
				messages.push(entry);
				if (!this.model && entry.message.role === "assistant") this.model = entry.message.model;
			} else if (entry.type === "compaction") {
				messages.push(entry);
			} else if (entry.type === "model_change") {
				this.model = entry.model;
			} else if (entry.type === "custom_message") {
				const message = customMessageEntryMessage(entry);
				if (message)
					messages.push({
						type: "message",
						id: entry.id,
						parentId: entry.parentId,
						timestamp: entry.timestamp,
						message,
					});
			} else if (entry.type === "custom") {
				const data = jobResultOf(entry);
				if (data) messages.push({ type: "jobResult", at: Date.parse(entry.timestamp), data });
			}
		}
		return messages;
	}

	/** Add the standalone cards listed in a tool result's `details.changes`. */
	#addFileChanges(added: ViewerBlock[], toolCallId: string, toolName: string, details: unknown, at: number): void {
		for (const change of fileChangeCalls(toolCallId, toolName, details)) {
			const card = fileChangeToolCall(change, at, this.deps.obfuscator);
			card.setExpanded(untrack(this.expanded));
			added.push({ kind: "tool", id: change.id, call: card });
		}
	}

	#rebuild(entries: readonly ViewerEntry[]): void {
		this.#retireRows();
		this.tools.clearCommitted();
		this.#settledJobs.clear();
		this.#tally.reset();
		this.#turnStartedAt = undefined;
		this.#append(entries);
	}

	#append(entries: readonly ViewerEntry[]): void {
		const added: ViewerBlock[] = [];
		const stream = this.#streamMessage;
		const persisted =
			stream &&
			entries.findLast(
				entry =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					sameAssistantTurn(stream, entry.message),
			);
		for (const entry of entries) {
			if (entry.type === "jobResult") {
				// The job's last frame supersedes the call's "running" result; its files follow from when it settled.
				const { toolCallId, toolName, result: frame } = entry.data;
				if (this.#settledJobs.has(toolCallId) || !this.tools.settleJob(toolCallId, frame, entry.at)) continue;
				this.#settledJobs.add(toolCallId);
				this.#addFileChanges(added, toolCallId, toolName, frame.details, entry.at);
				continue;
			}
			if (entry.type === "compaction") {
				added.push(compactionBlock(entry.id, entry, getPreservedArchive(entry.preserveData)?.frames.length ?? 0));
				continue;
			}
			const message = entry.message;
			switch (message.role) {
				case "user":
				case "developer": {
					// Only a prompt the user wrote starts the turn's clock: an agent-attributed one
					// (a subagent's assignment, an advisor's redirect) does not.
					if (message.role === "user" && message.attribution !== "agent") {
						this.#turnStartedAt = message.timestamp;
						this.#tally.reset();
					} else if (message.role === "developer" && message.synthetic) {
						// A synthetic developer message starts a fresh run (auto-continue, an approved
						// plan): only one the user set off is that run's prompt.
						this.#tally.reset();
						this.#turnStartedAt = message.userInitiated ? message.timestamp : undefined;
					}
					if (message.role !== "user") break;
					const parentIrc = parentIrcForDisplay(message);
					if (parentIrc) {
						added.push({
							kind: "parentIrc",
							id: entry.id,
							parentIrc,
							timestamp: message.timestamp,
						});
						break;
					}
					const richText = message.richText ?? legacyTextToRichText(userMessageDisplayText(message.content));
					const images = imageContent(message.content);
					if (richText.length === 0 && images.length === 0) break;
					added.push({
						kind: "user",
						id: entry.id,
						text: richTextToPlainCopy(richText),
						richText,
						synthetic: message.synthetic ?? false,
						timestamp: message.timestamp,
						liveSteered: message.liveSteered === true,
						images,
					});
					break;
				}
				case "assistant": {
					this.#links?.pending.add(message);
					const usage = this.#tally.add(message, this.#turnStartedAt);
					const reuse = persisted === entry ? this.#streamBlocks.peek() : [];
					added.push(...this.#replyBlocks(message, entry.id, true, reuse, usage));
					if (persisted === entry) {
						this.#streamMessage = undefined;
						this.#streamBlocks.set([]);
					}
					break;
				}
				case "toolResult": {
					// A fast background job can settle before its call's result is journaled.
					if (this.#settledJobs.has(message.toolCallId) || !this.tools.get(message.toolCallId)) break;
					this.tools.finish(message.toolCallId, message);
					this.#addFileChanges(added, message.toolCallId, message.toolName, message.details, message.timestamp);
					break;
				}
				case "compactionSummary":
					added.push(compactionBlock(entry.id, message, message.images?.length ?? 0));
					break;
				case "custom":
					if (message.display === false) break;
					if (message.customType === "handoff") {
						added.push({ kind: "handoff", id: entry.id, content: message.content });
					} else if (
						message.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE &&
						isIdleCompactionMarkerInfo(message.details)
					) {
						added.push({ kind: "compactionMarker", id: entry.id, info: message.details });
					} else if (message.display) {
						added.push({ kind: "message", id: entry.id, message });
					}
					break;
				case "branchSummary":
					added.push({ kind: "branch", id: entry.id, summary: message.summary });
					break;
				case "hookMessage":
					if (!message.display) break;
					added.push({ kind: "message", id: entry.id, message });
					break;
				case "fileMention":
					added.push({ kind: "message", id: entry.id, message });
					break;
			}
		}
		if (added.length > 0) this.blocks.set([...untrack(this.blocks), ...added]);
		this.#resolveLinks();
		this.touch();
	}

	#bindLinks(owner: AgentViewSession | string | undefined, cwd: string | undefined): boolean {
		if (typeof cwd !== "string" || !path.isAbsolute(cwd)) {
			cwd = undefined;
			owner = undefined;
		}
		if (this.#links?.owner === owner && this.#links?.cwd === cwd) return false;
		this.cwd.set(cwd);
		this.linkTargets.set(new Map());
		this.#links =
			owner && cwd
				? {
						owner,
						cwd,
						host: {
							viewSession: {},
							resolveAssistantMessageLinkHrefs: hrefs => {
								if (typeof owner === "string") {
									// A persisted header locates files; it does not supply live internal-URL capabilities.
									return resolveMarkdownLinkHrefs(
										hrefs.filter(href => {
											const scheme = extractUriScheme(href);
											return !scheme || scheme === "file";
										}),
										{ cwd },
									);
								}
								const manager = owner.sessionManager;
								return resolveMarkdownLinkHrefs(hrefs, {
									cwd,
									sessionFile: owner.sessionFile,
									settings: owner.settings,
									localProtocolOptions: {
										getArtifactsDir: () => manager.getArtifactsDir(),
										getSessionId: () => manager.getSessionId(),
									},
									skills: owner.skills,
									rules: owner.ttsrManager?.getRules(),
								});
							},
						},
						pending: new Set(),
						running: false,
					}
				: undefined;
		return true;
	}

	#resolveLinks(): void {
		const source = this.#links;
		if (!source || source.running || source.pending.size === 0) return;
		const messages = [...source.pending];
		source.pending.clear();
		source.running = true;
		void refreshAssistantMessageLinkTargets(source.host, messages)
			.then(targets => {
				if (!this.#disposed && this.#links === source) this.linkTargets.set(targets);
			})
			.catch(error => logger.debug("transcript viewer: link resolution failed", { error: String(error) }))
			.finally(() => {
				source.running = false;
				if (!this.#disposed && this.#links === source) this.#resolveLinks();
			});
	}

	/** The same reactive rows display previews and are adopted by saved history. */
	#replyBlocks(
		message: AssistantMessage,
		id: string,
		recorded: boolean,
		reuse: readonly ViewerBlock[],
		usage?: TurnUsageSummary,
	): ViewerBlock[] {
		// The parked Hub keeps the full reply before its tool cards; a standalone pane interleaves them.
		const timeline = this.deps.liveSession ? splitAssistantMessageToolTimeline(message) : undefined;
		const lead = timeline?.beforeTools ?? message;
		const shown =
			message.stopReason === "aborted" || message.stopReason === "error"
				? {
						...lead,
						stopReason: message.stopReason,
						errorMessage: message.errorMessage,
						retryRecovery: message.retryRecovery,
					}
				: lead;
		const byId = new Map(reuse.map(row => [row.id, row]));
		const replyRow = (id: string, view: ViewerAssistant, old: ViewerBlock | undefined): ViewerBlock => {
			if (old?.kind === "assistant") {
				old.id = id;
				old.view.set(view);
				return old;
			}
			return { kind: "assistant", id, view: signal(view) };
		};
		const rows = [
			replyRow(
				id,
				{
					message: shown,
					actionMessage: recorded ? message : undefined,
					usage,
					recorded,
					transient: !recorded && !timeline?.hasToolCalls,
				},
				reuse[0],
			),
		];
		for (const part of message.content) {
			if (part.type !== "toolCall") continue;
			const call = recorded ? this.tools.commit(part, message) : this.tools.get(part.id);
			if (!call) continue;
			const old = byId.get(part.id);
			rows.push(old?.kind === "tool" && old.call === call ? old : { kind: "tool", id: part.id, call });
			const after = timeline?.afterToolCalls.get(part.id);
			if (timeline && after) {
				const afterId = `after:${part.id}`;
				rows.push(
					replyRow(
						afterId,
						{
							message: after,
							contentOffset: timeline.contentOffsets.get(part.id),
							recorded,
							transient: !recorded && part.id === timeline.lastToolCallId,
						},
						byId.get(afterId),
					),
				);
			}
		}
		return rows;
	}

	// ─── Input ────────────────────────────────────────────────────────────

	replayExpanded(id: string): boolean {
		const anchor = this.#replayAnchor();
		return this.expanded() && (anchor === undefined || anchor === id);
	}

	toggleExpanded(replayAnchor?: string | null): void {
		const before = this.#replayAnchor.peek();
		const movedToReplay = typeof replayAnchor === "string" && before !== undefined && before !== replayAnchor;
		const expanded = !this.expanded.peek() || movedToReplay;
		batch(() => {
			this.#replayAnchor.set(replayAnchor);
			this.expanded.set(expanded);
		});
		this.tools.setExpanded(expanded);
		this.touch();
	}

	/** Esc: clear a non-empty draft, else close. */
	escape(): void {
		if (this.draft.text.trim() !== "") {
			this.draft = { text: "", cursor: 0 };
			this.touch();
			return;
		}
		this.deps.onClose();
	}

	submit(): void {
		const text = this.draft.text.trim();
		this.draft = { text: "", cursor: 0 };
		this.touch();
		if (!text) return;
		this.notice = undefined;
		const id = this.deps.agentId;
		if (this.deps.remote) {
			this.deps.remote.chat(id, text);
			return;
		}
		const lifecycle = this.deps.lifecycle;
		if (!lifecycle) return;
		void (async () => {
			try {
				// Revives a parked agent; steers a live one mid-turn; an extension's agent gets it through its receiver.
				await sendOperatorMessage(id, text, { lifecycle: lifecycle() });
			} catch (error) {
				this.notice = error instanceof Error ? error.message : String(error);
			}
			this.touch();
		})();
	}

	/** Scroll the terminal body by `delta` rows (against the last paint's geometry). */
	scrollBy(delta: number): void {
		const max = Math.max(0, this.bodyRows - this.bodyHeight);
		this.scroll = Math.max(0, Math.min(max, this.scroll + delta));
		this.followTail = this.scroll >= max;
		this.touch();
	}

	scrollToTop(): void {
		this.scrollBy(Number.NEGATIVE_INFINITY);
	}

	scrollToBottom(): void {
		this.scrollBy(Number.POSITIVE_INFINITY);
	}

	/** Terminal keys before the draft gets them; true when handled. */
	key(id: string, text: string | undefined): boolean {
		if (this.deps.hubKeys.includes(id)) {
			this.deps.onHubClose();
			return true;
		}
		if (id === "escape") {
			this.escape();
			return true;
		}
		if (this.deps.expandKeys.includes(id)) {
			this.toggleExpanded();
			return true;
		}
		// Typing a message takes every key; an empty draft leaves them to scrolling.
		if (!this.sendable || this.draft.text.trim() === "") {
			const page = Math.max(1, this.bodyHeight);
			const delta: Record<string, number> = {
				up: -1,
				down: 1,
				k: -1,
				j: 1,
				"shift+up": -5,
				"shift+down": 5,
				pageUp: -page,
				pageDown: page,
			};
			if (delta[id] !== undefined) {
				this.scrollBy(delta[id]);
				return true;
			}
			if (id === "home" || text === "g") {
				this.scrollToTop();
				return true;
			}
			if (id === "end" || text === "G") {
				this.scrollToBottom();
				return true;
			}
		}
		if (this.sendable && getKeybindings().matchesId(id, "tui.input.submit")) {
			this.submit();
			return true;
		}
		return false;
	}
}
