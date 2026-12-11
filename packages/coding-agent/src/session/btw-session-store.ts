import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { type FileLockHandle, isEnoent, logger, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import type { BtwThreadEvent, RestoredBtwThread } from "./btw-thread";
import { projectBtwConversation } from "./ephemeral-conversation";
import {
	AGENTS_PAUSED_CUSTOM_TYPE,
	createInterruptedToolResults,
	hasRestorableTurn,
	readAgentsPaused,
	readSessionExit,
	recordAgentsContinued,
} from "./exit-diagnostics";
import { USER_INTERRUPT_LABEL } from "./messages";
import { SessionManager } from "./session-manager";

const BTW_THREAD_METADATA = "btw:thread";
const imageSchema = type({ type: "'image'", data: "string", mimeType: "string" });
const eventBase = { version: "1", key: "string" } as const;
const eventSchema = type({
	...eventBase,
	op: "'create'",
	title: "string",
	"titleExplicit?": "boolean | undefined",
	"mainQuestion?": "string | undefined",
	createdAt: "number",
	anchorLeafId: "string | null",
	model: { provider: "string", id: "string" },
})
	.or({ ...eventBase, op: "'title'", title: "string" })
	.or({
		...eventBase,
		op: "'draft'",
		text: "string",
		"images?": imageSchema.array().or("undefined"),
		"imageLinks?": type("string | null").array().or("undefined"),
	})
	.or({ ...eventBase, op: "'read'", through: "number" })
	.or({
		...eventBase,
		op: "'request'",
		"input?": "string | undefined",
		"images?": imageSchema.array().or("undefined"),
		"timestamp?": "number | undefined",
	})
	.or({ ...eventBase, op: "'terminal'", "error?": "string | undefined" })
	.or({ ...eventBase, op: "'remove'", reason: "'deleted' | 'promoted'" });

type MetadataEvent = typeof eventSchema.infer;
type CreateEvent = Extract<MetadataEvent, { op: "create" }>;

interface ThreadMetadata {
	create: CreateEvent;
	title: string;
	draft: string;
	draftImages: RestoredBtwThread["draftImages"];
	draftImageLinks: RestoredBtwThread["draftImageLinks"];
	readThrough: number;
	error: string | undefined;
	request: (Extract<MetadataEvent, { op: "request" }> & { entryId: string }) | undefined;
	started: boolean;
	removed: boolean;
}

function threadMetadata(manager: SessionManager): ThreadMetadata | undefined {
	let metadata: ThreadMetadata | undefined;
	for (const entry of manager.getEntries()) {
		if (entry.type === "reset_boundary" && metadata) {
			metadata.request = undefined;
			metadata.error = undefined;
		}
		if (entry.type !== "custom" || entry.customType !== BTW_THREAD_METADATA) continue;
		const event = eventSchema(entry.data);
		if (event instanceof type.errors) throw new Error(`Invalid BTW session metadata: ${event.summary}`);
		if (event.op === "create") {
			if (metadata) {
				metadata.create = event;
				metadata.title = event.title;
				metadata.removed = false;
				continue;
			}
			metadata = {
				create: event,
				title: event.title,
				draft: "",
				draftImages: [],
				draftImageLinks: [],
				readThrough: 0,
				error: undefined,
				request: undefined,
				started: false,
				removed: false,
			};
			continue;
		}
		if (!metadata) throw new Error("BTW session metadata has no creation entry");
		switch (event.op) {
			case "title":
				metadata.title = event.title;
				break;
			case "draft":
				metadata.draft = event.text;
				metadata.draftImages = event.images ?? [];
				metadata.draftImageLinks = event.imageLinks?.map(link => link ?? undefined) ?? [];
				break;
			case "read":
				metadata.readThrough = event.through;
				break;
			case "request":
				metadata.started = true;
				metadata.request = { ...event, entryId: entry.id };
				metadata.error = undefined;
				break;
			case "terminal":
				metadata.started = true;
				metadata.request = undefined;
				metadata.error = event.error;
				break;
			case "remove":
				metadata.removed = true;
				break;
		}
	}
	return metadata;
}

/** A continuation may replace its ancestors in the view only if it retained their journal entries. */
function continuationChain(managers: readonly SessionManager[]): SessionManager[] | undefined {
	if (managers.length === 1) return [managers[0]];
	const byId = new Map(managers.map(manager => [manager.getSessionId(), manager]));
	const parents = new Set(managers.map(manager => manager.getHeader()?.continuationOf));
	const tips = managers.filter(manager => !parents.has(manager.getSessionId()));
	if (tips.length !== 1 || byId.size !== managers.length) return undefined;
	const tip = tips[0];
	const entries = tip.getEntriesView();
	const chain = [tip];
	let current = tip;
	for (;;) {
		const parentId = current.getHeader()?.continuationOf;
		const parent = parentId === undefined ? undefined : byId.get(parentId);
		if (!parent) break;
		if (chain.length === managers.length) return undefined;
		const prior = parent.getEntriesView();
		let shared = 0;
		while (shared < prior.length && Bun.deepEquals(prior[shared], entries[shared])) shared++;
		// The former owner may have exited after the continuation copied its journal.
		for (let i = shared; i < prior.length; i++) {
			const exit = readSessionExit(prior[i]!);
			if (exit?.kind !== "normal" || exit.pendingToolCalls?.length) return undefined;
		}
		chain.push(parent);
		current = parent;
	}
	return chain.length === managers.length ? chain.reverse() : undefined;
}

interface ThreadJournal {
	manager: SessionManager;
	create: CreateEvent;
}

/** Standard session journals own BTW history; these events only record thread presentation and membership. */
export class BtwSessionStore {
	readonly #managers = new Map<string, SessionManager>();
	readonly #conflicts: string[] = [];
	readonly #cwd: string;
	readonly #directory: string | undefined;
	#lease: FileLockHandle | undefined;
	#pending = Promise.resolve();

	constructor(cwd: string, directory?: string) {
		this.#cwd = cwd;
		this.#directory = directory;
	}

	static async open(artifactsDir: string | undefined, cwd: string): Promise<BtwSessionStore> {
		const directory = artifactsDir === undefined ? undefined : path.join(artifactsDir, "btw-history", "threads");
		const store = new BtwSessionStore(cwd, directory);
		if (directory === undefined) return store;
		await fs.mkdir(directory, { recursive: true, mode: 0o700 });
		store.#lease = tryAcquireFileLock(path.join(directory, "workspace")) ?? undefined;
		if (!store.#lease) throw new Error("This BTW workspace is already open in another session");
		try {
			await store.#loadManagers();
			await store.#recoverInterruptedRequests();
			return store;
		} catch (error) {
			await store.close().catch(() => {});
			throw error;
		}
	}

	static async readRecords(artifactsDir: string, cwd: string): Promise<readonly RestoredBtwThread[]> {
		const store = new BtwSessionStore(cwd, path.join(artifactsDir, "btw-history", "threads"));
		try {
			await store.#loadManagers();
			return store.getRecords();
		} finally {
			await store.close();
		}
	}

	get conflicts(): readonly string[] {
		return this.#conflicts;
	}

	async *#readJournals(): AsyncGenerator<ThreadJournal> {
		if (!this.#directory) return;
		let names: string[];
		try {
			names = await fs.readdir(this.#directory);
		} catch (error) {
			if (isEnoent(error)) return;
			throw error;
		}
		for (const name of names) {
			if (!name.endsWith(".jsonl")) continue;
			const manager = await SessionManager.open(path.join(this.#directory, name), this.#directory, undefined, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			let create: CreateEvent | undefined;
			try {
				create = threadMetadata(manager)?.create;
			} finally {
				if (!create) await manager.close();
			}
			if (create) yield { manager, create };
		}
	}

	async #loadManagers(): Promise<void> {
		const groups = new Map<string, ThreadJournal[]>();
		try {
			for await (const journal of this.#readJournals()) {
				const { key } = journal.create;
				const group = groups.get(key);
				if (group) group.push(journal);
				else groups.set(key, [journal]);
			}
			for (const [key, group] of groups) {
				const manager = continuationChain(group.map(journal => journal.manager))?.at(-1);
				if (manager) {
					this.#managers.set(key, manager);
					continue;
				}
				const message = `Conflicting BTW journals for "${group[0].create.title}" (${key}); all copies were kept.`;
				this.#conflicts.push(message);
				logger.warn(message, { files: group.map(journal => journal.manager.getSessionFile()) });
			}
		} finally {
			await Promise.all(
				[...groups.values()].flatMap(group =>
					group
						.filter(({ create, manager }) => this.#managers.get(create.key) !== manager)
						.map(({ manager }) => manager.close()),
				),
			);
		}
	}

	async #recoverInterruptedRequests(): Promise<void> {
		for (const [key, manager] of this.#managers) {
			const metadata = threadMetadata(manager);
			const request = metadata?.request;
			const branch = manager.getBranch();
			if (metadata?.removed) continue;
			const paused = readAgentsPaused(branch);
			if (paused) {
				for (let i = branch.length - 1; i >= 0; i--) {
					const entry = branch[i];
					if (entry.id === paused.markerId) break;
					if (entry.type !== "custom" || entry.customType !== BTW_THREAD_METADATA) continue;
					const event = eventSchema(entry.data);
					if (event instanceof type.errors || event.key !== key) continue;
					if (event.op === "request") break;
					if (event.op === "terminal") {
						if (event.error === USER_INTERRUPT_LABEL) {
							recordAgentsContinued(manager, paused.agentIds, 0);
							await manager.flush();
						}
						break;
					}
				}
				continue;
			}
			if (!request) continue;
			const requestIndex = branch.findIndex(entry => entry.id === request.entryId);
			if (requestIndex < 0) continue;
			const recorded = branch
				.slice(requestIndex + 1)
				.some(entry => entry.type === "message" && entry.message.role === "user");
			if (!recorded && request.input === undefined) continue;
			const last = manager.buildSessionContext().messages.at(-1);
			if (
				recorded &&
				!hasRestorableTurn(branch) &&
				!(last?.role === "assistant" && last.stopDetails?.type === "pause_turn")
			) {
				this.appendEvent({
					version: 1,
					key,
					op: "terminal",
					error: last?.role === "assistant" ? last.errorMessage : undefined,
				});
			} else {
				for (const result of createInterruptedToolResults(branch)) manager.appendMessage(result);
				manager.appendCustomEntry(AGENTS_PAUSED_CUSTOM_TYPE, {
					pausedAt: new Date().toISOString(),
					agentIds: [MAIN_AGENT_ID],
					...(!recorded
						? {
								pendingPrompt: { text: request.input, images: request.images, attribution: "user" },
							}
						: {}),
				});
			}
			await manager.flush();
		}
	}

	getSessionManager(key: string): SessionManager {
		let manager = this.#managers.get(key);
		if (manager) return manager;
		manager = this.#directory
			? SessionManager.create(this.#cwd, this.#directory, undefined, { suppressBreadcrumb: true })
			: SessionManager.inMemory(this.#cwd);
		this.#managers.set(key, manager);
		return manager;
	}

	getRecords(): readonly RestoredBtwThread[] {
		const records: RestoredBtwThread[] = [];
		for (const [key, manager] of this.#managers) {
			const metadata = threadMetadata(manager);
			if (!metadata || metadata.removed) continue;
			const checkpoint = projectBtwConversation(manager);
			const error =
				metadata.error ??
				(metadata.request && !readAgentsPaused(manager.getBranch())
					? "Reply interrupted before completion"
					: undefined);
			records.push({
				key,
				title: manager.getSessionName() ?? metadata.title,
				titleExplicit: metadata.create.titleExplicit,
				mainQuestion: metadata.create.mainQuestion,
				createdAt: metadata.create.createdAt,
				anchorLeafId: metadata.create.anchorLeafId,
				model: metadata.create.model,
				...checkpoint,
				started: metadata.started || checkpoint.turns.length > 0,
				draft: metadata.draft,
				draftImages: metadata.draftImages,
				draftImageLinks: metadata.draftImageLinks,
				readThrough: Math.min(metadata.readThrough, checkpoint.turns.length),
				phase: error ? "error" : "ready",
				error,
			});
		}
		return records.sort((left, right) => left.createdAt - right.createdAt || left.key.localeCompare(right.key));
	}

	appendEvent(event: BtwThreadEvent): void {
		// A failed physical deletion must leave the thread discoverable.
		if (event.op === "remove" && event.reason === "deleted") return;
		const manager = this.getSessionManager(event.key);
		const metadata: MetadataEvent =
			event.op === "draft" ? { ...event, imageLinks: event.imageLinks?.map(link => link ?? null) } : event;
		manager.appendCustomEntry(BTW_THREAD_METADATA, metadata);
		if (event.op === "create") {
			this.#pending = this.#pending.then(() => manager.ensureOnDisk());
			void this.#pending.catch(() => {});
		}
	}

	async flush(): Promise<void> {
		await this.#pending;
		await Promise.all([...this.#managers.values()].map(manager => manager.flush()));
	}

	async close(): Promise<void> {
		try {
			await this.#pending;
		} finally {
			try {
				await Promise.all([...this.#managers.values()].map(manager => manager.close()));
			} finally {
				this.#lease?.release();
				this.#lease = undefined;
			}
		}
	}

	async removeSession(key: string): Promise<void> {
		await this.#pending;
		const manager = this.#managers.get(key);
		if (!manager) return;
		const file = manager.getSessionFile();
		if (file && manager.getHeader()?.continuationOf !== undefined) {
			// Remove superseded copies first: if a delete fails, the complete journal stays discoverable.
			const copies: SessionManager[] = [];
			const releases: (() => void)[] = [];
			try {
				for await (const journal of this.#readJournals()) {
					if (journal.create.key === key) copies.push(journal.manager);
					else await journal.manager.close();
				}
				if (continuationChain(copies)?.at(-1)?.getSessionFile() !== file)
					throw new Error(`BTW journals changed or diverged for ${key}; no history was deleted`);
				const storage = manager.getStorage();
				for (const copy of copies) {
					const candidate = copy.getSessionFile()!;
					const release = storage.claimSession?.(copy.getSessionId(), candidate);
					if (!release) throw new Error(`BTW journal is open or replaced: ${path.basename(candidate)}`);
					releases.push(release);
				}
				// Acquiring the leases can race the last write of an owner that just exited.
				for (let i = 0; i < copies.length; i++) {
					const copy = copies[i];
					const candidate = copy.getSessionFile()!;
					const fresh = await SessionManager.open(candidate, copy.getSessionDir(), undefined, {
						throwIfMissing: true,
						suppressBreadcrumb: true,
					});
					copies[i] = fresh;
					await copy.close();
					if (fresh.getSessionId() !== copy.getSessionId())
						throw new Error(`BTW journal was replaced: ${path.basename(candidate)}`);
				}
				const chain = continuationChain(copies);
				if (!chain || chain.at(-1)?.getSessionFile() !== file)
					throw new Error(`BTW journals changed or diverged for ${key}; no history was deleted`);
				for (const copy of chain.slice(0, -1)) await copy.dropSession(copy.getSessionFile()!);
				await manager.dropSession(file);
			} finally {
				try {
					await Promise.all(copies.map(copy => copy.close()));
				} finally {
					for (const release of releases) release();
				}
			}
		} else if (file) {
			await manager.dropSession(file);
		}
		this.#managers.delete(key);
	}

	adoptClosedSession(key: string, manager: SessionManager): void {
		if (this.#managers.get(key) === manager) this.#managers.set(key, manager.cloneCurrentSession());
	}
}
