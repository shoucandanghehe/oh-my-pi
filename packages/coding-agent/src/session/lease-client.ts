import * as fs from "node:fs";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { SESSION_LEASE_WORKER_ARG } from "../cli/worker-selectors";
import { daemonDir, daemonEndpoint } from "../daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, type DaemonClient } from "../daemon/protocol";
import type * as LiveProjectMove from "./live-project-move";
import { type LeaseWriter, type MoveControl, SESSION_LEASES_KIND, type SessionOwnerInfo } from "./move-control";

const writerId = crypto.randomUUID();
let generation = 0;

export type LeaseRequest =
	| { method: "release"; params: { profile: string; key: string } }
	| { method: "claim"; params: { profile: string; key: string; session?: SessionOwnerInfo; writer: LeaseWriter } }
	| { method: "updateOwner"; params: { profile: string; key: string; session: SessionOwnerInfo } }
	| { method: "probe"; params: { profile: string; ids: readonly string[] } };
export type LeaseReply = { result: boolean | boolean[] | null | undefined } | { error: string };
export type LeaseWorkerInput =
	| { type: "init"; replies: MessagePort; state: Int32Array; dir: string; tcp?: string }
	| ({ type: "request"; posted: boolean } & LeaseRequest)
	| { type: "ack"; id: string; error?: string }
	| { type: "close" };
export type LeaseWorkerEvent =
	| { type: "control"; id: string; control: MoveControl }
	/** A posted request's reply is on the reply port. */
	| { type: "replied" }
	| { type: "lost"; error: string }
	/** The answer to `close`: no socket is left open. */
	| { type: "closed" };

/** How long the daemon may take to answer before its endpoint counts as {@link stalled}. */
const REPLY_TIMEOUT_MS = 1_000;

interface PostedRequest {
	/** Set for claims. */
	lease?: HeldLease;
	/** Set for releases, including a lease released while its claim is still in flight. */
	released?: () => void;
}

// Storage is synchronous. Only this worker runs the asynchronous daemon client; its
// dedicated reply port and futex do not pump user code inside a storage mutation.
class LeaseBridge {
	readonly writer: LeaseWriter = { id: writerId, generation: ++generation };
	readonly #worker: Worker;
	readonly #state = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT)); // [reply counter, connection lost]
	readonly #replies: MessagePort;
	#controls: Promise<void> = Promise.resolve();
	/** Replies taken off the port; the reply counter is ahead of it while one waits there. */
	#taken = 0;
	/** FIFO. A release during enrollment waits for its claim, then for the matching release if granted. */
	readonly #posted: PostedRequest[] = [];
	#watchdog: Timer | undefined;
	#closed = false;

	constructor(
		readonly endpoint: string,
		dir: string,
		tcp: string | undefined,
	) {
		const entry = workerHostEntry();
		this.#worker = entry
			? new Worker(entry, { type: "module", argv: [SESSION_LEASE_WORKER_ARG] })
			: new Worker(new URL("./lease-worker.ts", import.meta.url).href, { type: "module" });
		this.#worker.unref();
		const { port1, port2 } = new MessageChannel();
		this.#replies = port1;
		this.#worker.addEventListener("message", (event: MessageEvent<LeaseWorkerEvent>) => {
			const message = event.data;
			if (message.type === "closed") this.#worker.terminate();
			// A move control still on its way must not freeze a realm its thaw can no longer reach.
			else if (this.#closed) return;
			else if (message.type === "lost") this.close();
			else if (message.type === "replied") this.#drain();
			else this.#controls = this.#controls.then(() => this.#apply(message.id, message.control));
		});
		this.#worker.addEventListener("close", () => this.close());
		this.#worker.addEventListener("error", () => this.close());
		this.#worker.postMessage(
			{ type: "init", replies: port2, state: this.#state, dir, tcp } satisfies LeaseWorkerInput,
			[port2],
		);
	}

	async #apply(id: string, control: MoveControl): Promise<void> {
		try {
			if (control.phase === "freeze") {
				for (const id of control.ids) {
					if (heldKeys.get(`session:${id}`)?.rawHolders) {
						throw new Error(`Session ${id} has an uncooperative session holder`);
					}
				}
			}
			// The runtime depends on storage. Load it in the claiming realm only on an inbound move.
			const { applyMoveControl }: typeof LiveProjectMove = require("./live-project-move");
			await applyMoveControl(control);
			if (!this.#closed) this.#worker.postMessage({ type: "ack", id } satisfies LeaseWorkerInput);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			if (!this.#closed) this.#worker.postMessage({ type: "ack", id, error: detail } satisfies LeaseWorkerInput);
			else logger.error("Session move notification failed after the connection closed", { error: detail });
		}
	}

	/**
	 * Shut the connection, then the worker: ending the thread alone leaves its sockets open, and the
	 * daemon refuses the next bridge a claim this one still holds. The daemon keeps this process's claims for it a while
	 * (`SessionLeasesModule.disconnected`, or the next daemon image), so every lease held through
	 * this bridge goes back to the offline queue for the next bridge to reclaim.
	 */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		Atomics.store(this.#state, 1, 1);
		clearTimeout(this.#watchdog);
		if (bridges.get(this.endpoint) === this) bridges.delete(this.endpoint);
		this.#replies.close();
		this.#worker.postMessage({ type: "close" } satisfies LeaseWorkerInput);
		for (const { lease, released } of this.#posted) {
			if (lease && offline.has(lease)) lease.owner = "recovering";
			released?.();
		}
		this.#posted.length = 0;
		for (const lease of heldKeys.values()) {
			if (lease.owner !== this) continue;
			lease.owner = "recovering";
			watchOffline(lease, this.endpoint);
		}
		// Do not invent a thaw on transport loss: the coordinator might already
		// have published paths this realm has not received.
	}

	/** The daemon connection is gone; its claims wait in the daemon for this process to take them back. */
	get lost(): boolean {
		return Atomics.load(this.#state, 1) !== 0;
	}

	/**
	 * One synchronous request. An unanswered request stalls the endpoint; a lost connection does not.
	 * Posted requests are settled first, so this one never runs on an undecided claim.
	 */
	request(request: LeaseRequest): boolean | boolean[] | null | undefined {
		this.settle();
		if (this.lost) return this.#offline(request);
		this.#worker.postMessage({ type: "request", posted: false, ...request } satisfies LeaseWorkerInput);
		if (!this.#awaitReply()) {
			this.#stall(request.method);
			return this.#offline(request);
		}
		const reply = this.#takeReply();
		if (!reply || this.lost) return this.#offline(request);
		if ("error" in reply) throw new Error(reply.error);
		return reply.result;
	}

	/** Abandon this generation. Only a successor can confirm ownership. */
	#stall(method: LeaseRequest["method"]): void {
		// A claim the daemon still grants on this connection stays this process's to take back.
		this.close();
		const delayMs = Math.min((stalls.get(this.endpoint)?.delayMs ?? STALL_MIN_MS / 2) * 2, STALL_MAX_MS);
		stalls.set(this.endpoint, { retryAt: Date.now() + delayMs, delayMs });
		logger.warn("Session lease request timed out", { method, retryInMs: delayMs });
	}

	/** Wait for the oldest unanswered request's reply; false when the daemon did not answer in time. */
	#awaitReply(): boolean {
		return waitPast(this.#state, this.#taken, REPLY_TIMEOUT_MS);
	}

	#takeReply(): LeaseReply | undefined {
		this.#taken++;
		stalls.delete(this.endpoint);
		return receiveMessageOnPort(this.#replies)?.message;
	}

	/** Send a request without waiting; `lease` is the one a claim is for. */
	#post(request: LeaseRequest, entry: PostedRequest): void {
		this.#worker.postMessage({ type: "request", posted: true, ...request } satisfies LeaseWorkerInput);
		if (this.#posted.push(entry) === 1) this.#watch();
		else if (entry.released) this.#watchdog?.ref();
	}

	release(lease: HeldLease): Promise<void> | undefined {
		const pending = this.#posted.find(entry => entry.lease === lease);
		if (!pending && lease.owner !== this) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		if (pending) {
			pending.released = resolve;
			this.#watchdog?.ref();
		} else {
			this.#post({ method: "release", params: { profile: lease.profile, key: lease.key } }, { released: resolve });
		}
		return promise;
	}

	/** Hold the oldest posted request to the deadline a synchronous one gets. */
	#watch(): void {
		this.#watchdog = setTimeout(() => {
			const taken = this.#taken;
			this.#drain();
			if (this.#closed || this.#taken !== taken) return; // Answered behind a busy event loop.
			this.#stallPosted();
		}, REPLY_TIMEOUT_MS);
		if (!this.#posted.some(entry => entry.released)) this.#watchdog.unref();
	}

	#stallPosted(): void {
		this.#stall(this.#posted[0].lease ? "claim" : "release");
	}

	/**
	 * Claim this endpoint's offline leases without waiting: connecting to a daemon that just restarted takes
	 * long enough to freeze the UI. Each reply is applied when it arrives, or by {@link settle}.
	 */
	enroll(): void {
		for (const [lease, endpoint] of offline) {
			if (endpoint !== this.endpoint || this.#posted.some(entry => entry.lease === lease)) continue;
			const { profile, key, session } = lease;
			this.#post({ method: "claim", params: { profile, key, session, writer: this.writer } }, { lease });
		}
	}

	/** Wait for the reply to every posted request. */
	settle(): void {
		while (this.#posted.length && !this.lost) {
			if (!this.#awaitReply()) return this.#stallPosted();
			this.#applyPosted();
		}
		if (this.lost) this.close();
	}

	/** Apply the replies to posted requests that already arrived. */
	#drain(): void {
		while (this.#posted.length && !this.lost && Atomics.load(this.#state, 0) !== this.#taken) this.#applyPosted();
		if (this.lost) this.close();
	}

	#applyPosted(): void {
		const { lease, released } = this.#posted.shift()!;
		const reply = this.#takeReply();
		clearTimeout(this.#watchdog);
		if (this.#posted.length) this.#watch();
		if (released) {
			if (lease && reply && "result" in reply && reply.result === true && !this.lost) {
				// Released while its claim was on the way.
				this.#post({ method: "release", params: { profile: lease.profile, key: lease.key } }, { released });
			} else released();
			return;
		}
		if (!lease || !reply || ("result" in reply && reply.result === null)) return;
		if ("error" in reply) {
			// A move fence leaves ownership undecided. Only false transfers this writer to a sibling journal.
			if (lease.owner !== "recovering") logger.warn("Session lease enrollment deferred", { error: reply.error });
			lease.owner = "recovering";
			return;
		}
		lease.owner = reply.result ? this : "refused";
		offline.delete(lease);
		stopEmptyRetry();
	}

	#offline(request: LeaseRequest): null {
		this.close();
		// New claims can enroll offline. A lost release acknowledgement must not invalidate a committed write.
		if (request.method === "claim" || request.method === "release") return null;
		throw new SessionLeaseUnavailableError();
	}
}

/**
 * Wait until `state[0]` moves past `seen`; false once `timeoutMs` passes first. The worker counts a reply before it
 * notifies, so the previous request's notify can wake this wait before any reply to this one: "ok" alone does not
 * mean the word changed.
 */
function waitPast(state: Int32Array, seen: number, timeoutMs: number): boolean {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		if (Atomics.load(state, 0) !== seen) return true;
		const left = deadline - performance.now();
		if (left <= 0) return false;
		Atomics.wait(state, 0, seen, left);
	}
}

const bridges = new Map<string, LeaseBridge>();
const STALL_MIN_MS = 1_000;
const STALL_MAX_MS = 60_000;
/** Endpoints whose daemon did not answer in time, and when a bridge may talk to each again. */
const stalls = new Map<string, { retryAt: number; delayMs: number }>();

/** Whether `endpoint`'s daemon recently left a request unanswered; until it may be asked again, claims stay offline. */
function stalled(endpoint: string): boolean {
	return Date.now() < (stalls.get(endpoint)?.retryAt ?? 0);
}

function daemonTarget() {
	const tcp = process.env[DAEMON_TCP_ENV];
	const socket = daemonEndpoint();
	return { endpoint: tcp ? `${socket}\u0000${tcp}` : socket, socket, tcp };
}

function bridge({ endpoint, socket, tcp } = daemonTarget()): LeaseBridge | undefined {
	if (stalled(endpoint)) return undefined;
	const existing = bridges.get(endpoint);
	if (existing && !existing.lost) return existing;
	// A lost bridge stays registered until the host handles its worker's `lost` event; a request
	// before then would fail (and fence offline enrollment) on a connection that is already gone.
	existing?.close();
	// The test runner must never reach the user's daemon, only one a test isolated via the env.
	if (!tcp && isBunTestRuntime() && !process.env[DAEMON_DIR_ENV]) return undefined;
	// No daemon to probe; avoid even creating a thread in an offline Unix process.
	if (!tcp && process.platform !== "win32" && !fs.lstatSync(socket, { throwIfNoEntry: false })) return undefined;
	const client = new LeaseBridge(endpoint, daemonDir(), tcp);
	bridges.set(endpoint, client);
	return client;
}

export interface LeaseHandle {
	assertHeld(): void;
	release(): void | Promise<void>;
}
interface HeldLease {
	key: string;
	profile: string;
	session?: SessionOwnerInfo;
	/** Offline from birth is distinct from losing a confirmed claim. */
	owner: LeaseBridge | "offline" | "recovering" | "refused";
	share: boolean;
	refs: number;
	rawHolders: number;
}

/** The daemon has yet to confirm a previously held or timed-out claim. */
export class SessionLeaseUnavailableError extends Error {
	constructor() {
		super("Session write ownership is awaiting confirmation from the daemon");
		this.name = "SessionLeaseUnavailableError";
	}
}

/** A live descriptor outlasted its claim, and a different writer now holds it. */
export class SessionLeaseLostError extends Error {
	constructor() {
		super("Another writer holds this session");
		this.name = "SessionLeaseLostError";
	}
}

const heldKeys = new Map<string, HeldLease>();
const offline = new Map<HeldLease, string>();
let retry: Timer | undefined;

function stopEmptyRetry(): void {
	if (!offline.size && retry) {
		clearInterval(retry);
		retry = undefined;
	}
}

/**
 * The endpoint's bridge after enrolling its offline claims. Enrollment can lose the bridge (a restarting
 * daemon refused the claim), so it is resolved again for the caller's own request.
 */
function enrolledBridge(target = daemonTarget()): LeaseBridge | undefined {
	const client = bridge(target);
	if (!client || !offline.size) return client;
	client.enroll();
	client.settle();
	return bridge(target);
}

function watchOffline(lease: HeldLease, endpoint: string): void {
	offline.set(lease, endpoint);
	// A CLI can start its daemon lazily, after a draft has already opened.
	// Idle drafts have no later append on which to notice that transition.
	if (!retry)
		retry = setInterval(() => {
			const target = daemonTarget();
			try {
				bridge(target)?.enroll();
			} catch (error) {
				logger.warn("Session lease bridge unavailable", { error: String(error) });
			}
		}, 500).unref();
}

function checkLease(lease: HeldLease): void {
	// The shared lost flag can arrive before the worker's event.
	if (lease.owner instanceof LeaseBridge && lease.owner.lost) lease.owner.close();
	if (lease.owner === "recovering" || (lease.owner === "offline" && offline.has(lease))) {
		const target = daemonTarget();
		enrolledBridge(target);
		if (lease.owner === "recovering" || stalled(target.endpoint)) throw new SessionLeaseUnavailableError();
	}
	if (lease.owner === "refused") throw new SessionLeaseLostError();
}

/** Check the session id as well as the independent path lease held by an append descriptor. */
export function checkSessionLease(sessionId: string): void {
	const held = heldKeys.get(`session:${sessionId}`);
	if (held) checkLease(held);
}

/** A held key can be shared by managers/writers in this realm, but never by a GC reservation. */
export function claimLease(
	profile: string,
	key: string,
	{ share, session, managed }: { share: boolean; session?: SessionOwnerInfo; managed?: boolean },
): LeaseHandle | null {
	let held = heldKeys.get(key);
	if (held) {
		if (!share || !held.share || held.profile !== profile) return null;
		if (held.owner === "refused") return null;
		checkLease(held);
		if (session && managed && held.refs === held.rawHolders) updateSessionOwner(profile, session);
		held.refs++;
		if (managed && held.owner === "offline" && !offline.has(held)) watchOffline(held, daemonTarget().endpoint);
	} else {
		const target = daemonTarget();
		const client = enrolledBridge(target);
		const granted = client?.request({ method: "claim", params: { profile, key, session, writer: client.writer } });
		if (granted === false) return null;
		const recovering = stalled(target.endpoint);
		if (recovering && !(managed && session)) throw new SessionLeaseUnavailableError();
		const owner = client && granted === true ? client : recovering ? "recovering" : "offline";
		held = { key, profile, session, owner, refs: 1, rawHolders: 0, share };
		heldKeys.set(key, held);
		if (typeof owner === "string" && (key.startsWith("session:") || managed)) watchOffline(held, target.endpoint);
	}
	const raw = session !== undefined && !managed;
	if (raw) held.rawHolders++;
	const claim = held;
	let released = false;
	return {
		assertHeld: () => checkLease(claim),
		release: () => {
			if (released) return;
			released = true;
			if (raw) claim.rawHolders--;
			if (--claim.refs !== 0) return;
			heldKeys.delete(key);
			const endpoint = offline.get(claim);
			if (endpoint !== undefined) {
				offline.delete(claim);
				stopEmptyRetry();
				return bridges.get(endpoint)?.release(claim);
			}
			// A lost connection's claims expire in the daemon unless this process takes them back.
			if (claim.owner instanceof LeaseBridge && !claim.owner.lost) {
				// A short-lived publish lock is the commit barrier of a synchronous
				// file operation. A different connection can claim it as soon as we return.
				if (!managed && key.startsWith("publish:")) {
					claim.owner.request({ method: "release", params: { profile, key } });
					return;
				}
				return claim.owner.release(claim);
			}
		},
	};
}

/** Update an existing writer's identity without dropping its ownership or acquiring another reference. */
export function updateSessionOwner(profile: string, session: SessionOwnerInfo): void {
	const key = `session:${session.id}`;
	const held = heldKeys.get(key);
	if (!held?.session || held.profile !== profile) throw new Error(`No ownership claim on ${session.id}`);
	checkLease(held);
	if (
		held.owner instanceof LeaseBridge &&
		held.owner.request({ method: "updateOwner", params: { profile, key, session } }) === null
	) {
		throw new SessionLeaseUnavailableError();
	}
	held.session = session;
}

/** This realm owns the session as a writer, not as a GC reservation. */
export function localLeaseHeld(profile: string, key: string): boolean {
	const lease = heldKeys.get(key);
	return lease?.profile === profile && lease.share && lease.owner !== "refused";
}

export function tryAcquireSessionLease(sessionId: string, profile = getSessionsDir()): LeaseHandle | null {
	return claimLease(profile, `session:${sessionId}`, { share: false });
}

export interface SessionLeaseReport {
	held: string[];
	unknown: string[];
}

/** One non-acquiring broker probe for the whole batch. Local reservations count even offline. */
export function probeSessionLeases(ids: readonly string[], profile = getSessionsDir()): SessionLeaseReport {
	const report: SessionLeaseReport = { held: [], unknown: [] };
	if (!ids.length) return report;
	let remote: boolean[] | undefined;
	let failed = false;
	// A daemon that just left a request unanswered may hold any of them.
	const target = daemonTarget();
	if (stalled(target.endpoint)) failed = true;
	else if (!ids.every(id => heldKeys.has(`session:${id}`))) {
		try {
			const client = enrolledBridge(target);
			const result = client?.request({ method: "probe", params: { profile, ids } });
			if (Array.isArray(result)) remote = result;
			else if (stalled(target.endpoint)) failed = true;
		} catch {
			failed = true;
		}
	}
	for (const [index, id] of ids.entries()) {
		if (heldKeys.has(`session:${id}`) || remote?.[index]) report.held.push(id);
		else if (failed) report.unknown.push(id);
	}
	return report;
}

export function isSessionLeaseHeld(id: string): boolean | null {
	const { held, unknown } = probeSessionLeases([id]);
	return unknown.length ? null : held.length !== 0;
}

/** Distribution smoke: exercise the bundled worker against the already-isolated, running daemon. */
export async function smokeTestSessionLeaseWorker(peer: DaemonClient): Promise<void> {
	const profile = getSessionsDir(daemonDir());
	const id = `smoke-${crypto.randomUUID()}`;
	const params = { profile, key: `session:${id}` };
	const lease = tryAcquireSessionLease(id, profile);
	if (!lease) throw new Error("Session lease worker smoke: first claim refused");
	try {
		const [held] = await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [id] });
		if (!held) throw new Error("Session lease worker smoke: daemon did not see the worker's claim");
	} finally {
		await lease.release();
	}
	if (!(await peer.call<boolean>(SESSION_LEASES_KIND, "claim", params))) {
		throw new Error("Session lease worker smoke: worker did not release its claim");
	}
	try {
		if (!probeSessionLeases([id], profile).held.includes(id)) {
			throw new Error("Session lease worker smoke: worker did not see the peer's claim");
		}
	} finally {
		await peer.call(SESSION_LEASES_KIND, "release", params);
	}
}
