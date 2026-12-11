import type { AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { type ConversationPosition, continuesConversation } from "../modes/utils/conversation-position";
import { parseSlashCommand } from "../slash-commands/helpers/parse";
import type { AgentViewSession } from "./agent-session-handle";
import type { RestoredQueuedInput, RestoredQueuedMessage } from "./agent-session-types";
import type { CompactMode } from "./compaction";

export interface CompactionQueuedMessage {
	text: string;
	richText?: readonly RichTextPart[];
	mode: "steer" | "followUp";
	images?: ImageContent[];
	imageLinks?: (string | undefined)[];
	audios?: AudioContent[];
	audioLinks?: (string | undefined)[];
}

/** The request belongs to a particular conversation, not whichever branch the view shows next. */
export interface YieldCompaction extends ConversationPosition {
	text: string;
	richText?: readonly RichTextPart[];
	images?: ImageContent[];
	imageLinks?: (string | undefined)[];
	audios?: AudioContent[];
	audioLinks?: (string | undefined)[];
	instructions?: string;
	mode?: CompactMode;
}

/** A later /compact can still be a held row behind an earlier one. Withdrawing
 * it also withdraws everything waiting for that compaction, in submission order. */
export function takeHeldForEdit(
	messages: CompactionQueuedMessage[],
	target: CompactionQueuedMessage,
): CompactionQueuedMessage[] {
	const index = messages.indexOf(target);
	if (index < 0) return [];
	return parseSlashCommand(target.text)?.name === "compact" ? messages.splice(index) : messages.splice(index, 1);
}

export function queueEntriesForDraft(
	{ steering, followUp }: RestoredQueuedInput,
	{ request, messages, origin }: Pick<SessionCommandQueue, "request" | "messages" | "origin">,
): (RestoredQueuedMessage & { imageLinks?: (string | undefined)[] })[] {
	if (request || origin) {
		return [...steering, ...followUp, ...(request ? [request] : []), ...messages];
	}
	return [
		...steering,
		...messages.filter(message => message.mode === "steer"),
		...followUp,
		...messages.filter(message => message.mode === "followUp"),
	];
}

interface CommandQueueHost {
	settleSubmissions(): Promise<void>;
	hasPendingSubmission(): boolean;
	/** Whether the captured session can still be served, independent of pane focus. */
	isCurrent(): boolean;
	restore(): void;
	changed(): void;
	/** Main can release the barrier just before its existing before-flush hook returns. */
	execute(request: YieldCompaction, release: () => void): Promise<void>;
	flush(): Promise<void>;
	alreadyCompacting?(request: YieldCompaction): void;
}

/** One deferred-command barrier per standard session, shared by Main and side views. */
export class SessionCommandQueue {
	request: YieldCompaction | undefined;
	messages: CompactionQueuedMessage[] = [];
	origin: ConversationPosition | undefined;
	#watcher: Promise<void> | undefined;
	#flushing: Promise<void> | undefined;
	#drainingMessage: CompactionQueuedMessage | undefined;
	#executing = false;
	readonly #submissions = new Set<Promise<void>>();

	get isRunning(): boolean {
		return this.#watcher !== undefined;
	}

	get isFlushing(): boolean {
		return this.#flushing !== undefined;
	}

	/** The held message already reserved by the drain; the rest remain editable. */
	get drainingMessage(): CompactionQueuedMessage | undefined {
		return this.#drainingMessage;
	}

	get holdsInput(): boolean {
		return Boolean(this.request || this.#executing || this.isFlushing || (this.isRunning && this.messages.length));
	}

	/** Reserve work still in view-side preparation, until it reaches session admission. */
	trackSubmission(admission: Promise<void>): void {
		this.#submissions.add(admission);
		const remove = () => this.#submissions.delete(admission);
		void admission.then(remove, remove);
	}

	takeForRestore(): Pick<SessionCommandQueue, "request" | "messages" | "origin"> {
		const { request, messages, origin } = this;
		this.request = undefined;
		this.messages = [];
		this.origin = undefined;
		return { request, messages, origin };
	}

	/** An active request or another consumer's drain owns delivery. Reentrant flushes do not join it. */
	flush(operation: () => Promise<void>): Promise<void> {
		if (this.request || this.#executing || this.#flushing) return Promise.resolve();
		this.#flushing = Promise.resolve()
			.then(() => {
				if (!this.request && !this.#executing) return operation();
			})
			.finally(() => {
				this.#flushing = undefined;
			});
		return this.#flushing;
	}

	drain(
		session: AgentViewSession,
		host: {
			execute(message: CompactionQueuedMessage): Promise<void>;
			restore(): void;
			changed(): void;
		},
	): Promise<void> {
		return this.flush(async () => {
			while (this.messages.length && !this.request && !session.isCompacting) {
				if (session.isSessionTransitioning) {
					await session.waitForSessionTransition();
					continue;
				}
				if (this.origin && !continuesConversation(session.sessionManager, this.origin)) {
					host.restore();
					return;
				}
				const message = this.messages[0]!;
				this.#drainingMessage = message;
				try {
					host.changed();
					await host.execute(message);
				} finally {
					this.#drainingMessage = undefined;
				}
				const index = this.messages.indexOf(message);
				if (index >= 0) this.messages.splice(index, 1);
			}
			if (this.messages.length === 0) this.origin = undefined;
			host.changed();
		});
	}

	run(session: AgentViewSession, host: CommandQueueHost): Promise<void> {
		if (!this.#watcher) {
			// Keep a worker mirror current even when the pane that queued the request loses focus.
			const detach = session.subscribe(() => {});
			this.#watcher = this.#watch(session, host).finally(() => {
				detach();
				this.#watcher = undefined;
			});
		}
		return this.#watcher;
	}

	async #watch(session: AgentViewSession, host: CommandQueueHost): Promise<void> {
		let request = this.request;
		if (!request) return;
		while (true) {
			await session.waitForIdle();
			await host.settleSubmissions();
			await Promise.allSettled(this.#submissions);
			await session.waitForAdmittedSubmissions();
			if (session.isSessionTransitioning) await session.waitForSessionTransition();
			await session.waitForRunEnd();
			await this.#flushing;
			if (!host.isCurrent()) return;
			if (this.request && this.request !== request) {
				request = this.request;
				continue;
			}
			if (!this.request && this.messages.length === 0) return;
			if (
				!session.isStreaming &&
				!session.isRetrying &&
				!session.isSessionTransitioning &&
				!session.hasAdmittedSubmission &&
				!session.isRunActive &&
				session.queuedMessageCount === 0 &&
				!host.hasPendingSubmission() &&
				this.#submissions.size === 0
			) {
				break;
			}
			await Bun.sleep(10);
		}
		if (!continuesConversation(session.sessionManager, request)) {
			host.restore();
			return;
		}
		const withdrawn = !this.request;
		this.request = undefined;
		this.origin = { sessionId: request.sessionId, leafId: request.leafId };
		this.#executing = true;
		try {
			host.changed();
			if (session.isCompacting) {
				if (!withdrawn) host.alreadyCompacting?.(request);
				while (session.isCompacting) await Bun.sleep(10);
			} else if (!withdrawn) {
				await host.execute(request, () => {
					this.#executing = false;
				});
			}
			if (this.#executing) {
				this.#executing = false;
				if (host.isCurrent()) await host.flush();
			}
		} finally {
			this.#executing = false;
		}
		if (this.request) await this.#watch(session, host);
	}
}

const queues = new WeakMap<AgentViewSession, SessionCommandQueue>();

export function sessionCommandQueue(session: AgentViewSession): SessionCommandQueue {
	let queue = queues.get(session);
	if (!queue) {
		queue = new SessionCommandQueue();
		queues.set(session, queue);
	}
	return queue;
}
