import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { EphemeralConversationTurn } from "./ephemeral-conversation";
import type { SessionEntry } from "./session-entries";

export interface BtwThreadModelRef {
	provider: string;
	id: string;
}

export interface BtwPromotionRequest {
	anchorLeafId: string;
	sessionId: string;
	turns: readonly EphemeralConversationTurn[];
	/** Effective standard history, including consecutive inputs and tool messages. */
	messages?: readonly AgentMessage[];
}

export interface BtwPromotionLifecycle {
	prepare(): void | Promise<void>;
	rollback(): void | Promise<void>;
}

interface BtwThreadEventBase {
	version: 1;
	key: string;
}

export type BtwThreadEvent =
	| (BtwThreadEventBase & {
			op: "create";
			title: string;
			titleExplicit?: boolean;
			mainQuestion?: string;
			createdAt: number;
			anchorLeafId: string | null;
			model: BtwThreadModelRef;
	  })
	| (BtwThreadEventBase & { op: "title"; title: string })
	| (BtwThreadEventBase & { op: "draft"; text: string; images?: ImageContent[]; imageLinks?: (string | undefined)[] })
	| (BtwThreadEventBase & { op: "read"; through: number })
	| (BtwThreadEventBase & { op: "request"; input?: string; images?: ImageContent[]; timestamp?: number })
	| (BtwThreadEventBase & { op: "terminal"; error?: string })
	| (BtwThreadEventBase & { op: "remove"; reason: "deleted" | "promoted" });

export interface RestoredBtwThread {
	key: string;
	title: string;
	/** User-supplied headings must survive restoration without automatic renaming. */
	titleExplicit?: boolean;
	/** Original `/btw` question for threads shown in Main's transcript. */
	mainQuestion?: string;
	createdAt: number;
	anchorLeafId: string | null;
	model: BtwThreadModelRef;
	sideSessionId: string;
	trailingMessages?: readonly AgentMessage[];
	baseMessages?: readonly AgentMessage[];
	turns: readonly EphemeralConversationTurn[];
	/** A request was started even if it left no completed turns. */
	started?: boolean;
	draft: string;
	draftImages: ImageContent[];
	draftImageLinks: (string | undefined)[];
	readThrough: number;
	phase: "ready" | "error";
	error?: string;
}

const BTW_THREAD_CUSTOM_TYPE = "btw-thread";
const BTW_THREAD_EVENT_VERSION = 1;

export interface LegacyBtwPausedRequest {
	input: string;
	images?: ImageContent[];
	timestamp: number;
}

export interface LegacyRestoredBtwThread extends RestoredBtwThread {
	pausedRequest?: LegacyBtwPausedRequest;
}

type LegacyBtwThreadEvent =
	| (BtwThreadEventBase & {
			op: "create";
			title: string;
			createdAt: number;
			anchorLeafId: string;
			model: BtwThreadModelRef;
			sideSessionId: string;
			baseMessages: readonly AgentMessage[];
			turns: readonly EphemeralConversationTurn[];
	  })
	| (BtwThreadEventBase & { op: "turn"; turn: EphemeralConversationTurn })
	| (BtwThreadEventBase & { op: "draft"; text: string; images?: ImageContent[]; imageLinks?: (string | undefined)[] })
	| (BtwThreadEventBase & { op: "read"; through: number })
	| (BtwThreadEventBase & { op: "request"; input?: string; images?: ImageContent[]; timestamp?: number })
	| (BtwThreadEventBase & { op: "terminal"; error?: string })
	| (BtwThreadEventBase & { op: "remove"; reason: "deleted" | "promoted" });

interface MutableRestoredBtwThread {
	key: string;
	title: string;
	createdAt: number;
	anchorLeafId: string;
	model: BtwThreadModelRef;
	sideSessionId: string;
	baseMessages: readonly AgentMessage[];
	turns: EphemeralConversationTurn[];
	draft: string;
	draftImages: ImageContent[];
	draftImageLinks: (string | undefined)[];
	readThrough: number;
	phase: "ready" | "running" | "error";
	error?: string;
	pausedRequest?: LegacyBtwPausedRequest;
}

function parseModelRef(value: unknown): BtwThreadModelRef | undefined {
	const data = isRecord(value) ? value : undefined;
	if (!data || typeof data.provider !== "string" || !data.provider || typeof data.id !== "string" || !data.id) {
		return undefined;
	}
	return { provider: data.provider, id: data.id };
}

function parseEvent(value: unknown): LegacyBtwThreadEvent | undefined {
	const data = isRecord(value) ? value : undefined;
	if (data?.version !== BTW_THREAD_EVENT_VERSION || typeof data.key !== "string" || !data.key) return undefined;
	const base = { version: BTW_THREAD_EVENT_VERSION, key: data.key } as const;
	if (data.op === "create") {
		const model = parseModelRef(data.model);
		if (
			!model ||
			typeof data.title !== "string" ||
			typeof data.createdAt !== "number" ||
			!Number.isFinite(data.createdAt) ||
			typeof data.anchorLeafId !== "string" ||
			!data.anchorLeafId ||
			typeof data.sideSessionId !== "string" ||
			!data.sideSessionId ||
			!Array.isArray(data.baseMessages) ||
			!Array.isArray(data.turns)
		) {
			return undefined;
		}
		return {
			...base,
			op: "create",
			title: data.title,
			createdAt: data.createdAt,
			anchorLeafId: data.anchorLeafId,
			model,
			sideSessionId: data.sideSessionId,
			baseMessages: data.baseMessages as AgentMessage[],
			turns: data.turns as EphemeralConversationTurn[],
		};
	}
	if (data.op === "turn" && isRecord(data.turn)) {
		return { ...base, op: "turn", turn: data.turn as unknown as EphemeralConversationTurn };
	}
	if (data.op === "draft" && typeof data.text === "string") {
		return {
			...base,
			op: "draft",
			text: data.text,
			images: Array.isArray(data.images) ? (data.images as ImageContent[]) : undefined,
			imageLinks: Array.isArray(data.imageLinks)
				? data.imageLinks.map(link => (typeof link === "string" ? link : undefined))
				: undefined,
		};
	}
	if (data.op === "read" && typeof data.through === "number" && Number.isInteger(data.through) && data.through >= 0) {
		return { ...base, op: "read", through: data.through };
	}
	if (data.op === "request") {
		if (data.input === undefined && data.timestamp === undefined) return { ...base, op: "request" };
		const images = Array.isArray(data.images) ? (data.images as ImageContent[]) : undefined;
		if (
			typeof data.input !== "string" ||
			(!data.input && !images?.length) ||
			typeof data.timestamp !== "number" ||
			!Number.isFinite(data.timestamp)
		) {
			return undefined;
		}
		return { ...base, op: "request", input: data.input, images, timestamp: data.timestamp };
	}
	if (data.op === "terminal" && (data.error === undefined || typeof data.error === "string")) {
		return { ...base, op: "terminal", error: data.error };
	}
	if (data.op === "remove" && (data.reason === "deleted" || data.reason === "promoted")) {
		return { ...base, op: "remove", reason: data.reason };
	}
	return undefined;
}

/** Replay the append-only BTW child journal embedded in a parent session. */
export function restoreLegacyBtwJournal(entries: Iterable<SessionEntry>): LegacyRestoredBtwThread[] {
	const threads = new Map<string, MutableRestoredBtwThread>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== BTW_THREAD_CUSTOM_TYPE) continue;
		const event = parseEvent(entry.data);
		if (!event) continue;
		if (event.op === "create") {
			if (threads.has(event.key)) continue;
			threads.set(event.key, {
				key: event.key,
				title: event.title,
				createdAt: event.createdAt,
				anchorLeafId: event.anchorLeafId,
				model: event.model,
				sideSessionId: event.sideSessionId,
				baseMessages: event.baseMessages,
				turns: [...event.turns],
				draft: "",
				draftImages: [],
				draftImageLinks: [],
				readThrough: 0,
				phase: "ready",
			});
			continue;
		}
		const thread = threads.get(event.key);
		if (!thread) continue;
		switch (event.op) {
			case "turn":
				thread.turns.push(event.turn);
				thread.phase = "ready";
				thread.pausedRequest = undefined;
				thread.error = undefined;
				break;
			case "draft":
				thread.draft = event.text;
				thread.draftImages = event.images ?? [];
				thread.draftImageLinks = event.imageLinks ?? [];
				break;
			case "read":
				thread.readThrough = Math.min(event.through, thread.turns.length);
				break;
			case "request":
				thread.phase = "running";
				thread.error = undefined;
				thread.pausedRequest =
					event.input !== undefined && event.timestamp !== undefined
						? { input: event.input, images: event.images, timestamp: event.timestamp }
						: undefined;
				break;
			case "terminal":
				thread.phase = event.error ? "error" : "ready";
				thread.error = event.error;
				thread.pausedRequest = undefined;
				break;
			case "remove":
				threads.delete(event.key);
				break;
		}
	}
	return [...threads.values()].map(thread => {
		const interrupted = thread.phase === "running" && thread.pausedRequest === undefined;
		return {
			...thread,
			phase: thread.phase === "running" ? (interrupted ? "error" : "ready") : thread.phase,
			error: interrupted ? "Reply interrupted before completion" : thread.error,
		};
	});
}
