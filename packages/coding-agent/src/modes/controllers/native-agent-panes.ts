import { type AnsiWorkspace, type Signal, signal } from "@oh-my-pi/pi-tui";
import { type NativeClock, SYSTEM_CLOCK } from "@oh-my-pi/pi-tui/native/connection";
import type { RegistryEvent } from "../../registry/agent-registry";
import type { AgentWorkspaceSurface } from "../agent-workspace-pane";
import type { NativeWorkspace } from "../native-workspace/workspace";

interface AgentPane {
	manual: boolean;
	protect?: () => boolean;
	petrification?: Signal<number | undefined>;
	cancelClose?: () => void;
}

interface NativeAgentPaneOptions {
	workspace: Pick<NativeWorkspace, "open" | "get" | "isFocused" | "close"> | AnsiWorkspace;
	create(
		id: string,
		close: () => void,
		rows: () => number,
		columns: () => number,
		writeRaw?: (data: string) => void,
		nativeSupports?: (kind: string) => boolean,
	): AgentWorkspaceSurface;
	isRunning(id: string): boolean;
	error(error: unknown): void;
	clock?: NativeClock;
}

const CLOSE_GRACE_MS = 3000;

/** Return the pane to its live colors when the animation is cancelled. */
export function animatePanePetrification(
	progress: Signal<number | undefined>,
	eligible: () => boolean,
	close: () => void,
	clock = SYSTEM_CLOCK,
): () => void {
	const started = clock.now();
	let cancelFrame: (() => void) | undefined;
	const cancel = () => {
		cancelFrame?.();
		progress.set(undefined);
	};
	const frame = () => {
		if (!eligible()) return cancel();
		const left = CLOSE_GRACE_MS - (clock.now() - started);
		if (left <= 0) return close();
		progress.set(1 - left / CLOSE_GRACE_MS);
		cancelFrame = clock.setTimeout(frame, Math.min(1000 / 60, left));
	};
	frame();
	return cancel;
}

/** Follow the running roster without reopening a dismissed pane or auto-closing a pinned one. */
export class NativeAgentPanes {
	readonly #panes = new Map<string, AgentPane>();
	readonly #running = new Set<string>();
	readonly #dismissed = new Set<string>();
	#generation = 0;

	constructor(readonly options: NativeAgentPaneOptions) {}

	handle(event: RegistryEvent): void {
		const { ref } = event;
		if (ref.kind !== "sub" || event.type === "metadata_changed") return;
		const pane = this.#panes.get(ref.id);
		const running = event.type !== "removed" && ref.status === "running";
		if (running) {
			this.#running.add(ref.id);
			if (pane) {
				pane.cancelClose?.();
				pane.cancelClose = undefined;
			}
			if ("get" in this.options.workspace) {
				if (!pane && !this.#dismissed.has(ref.id)) void this.#open(ref.id, false).catch(this.options.error);
			} else this.refill();
			return;
		}
		this.#running.delete(ref.id);
		this.#dismissed.delete(ref.id);
		if (pane) this.#scheduleClose(ref.id, pane);
	}

	open(id: string): Promise<void> {
		return this.#open(id, true);
	}

	/** Try running agents that did not fit before the workspace freed or gained room. */
	refill(): void {
		if ("get" in this.options.workspace) return;
		for (const id of this.#running) {
			if (this.#panes.has(id) || this.#dismissed.has(id) || !this.options.isRunning(id)) continue;
			void this.#open(id, false).catch(this.options.error);
		}
	}

	async #open(id: string, manual: boolean): Promise<void> {
		let pane = this.#panes.get(id);
		if (pane) {
			if (!manual) return;
			pane.manual = true;
			pane.cancelClose?.();
			pane.cancelClose = undefined;
		} else {
			pane = { manual };
			this.#panes.set(id, pane);
		}
		const entry = pane;
		const generation = this.#generation;
		const { workspace } = this.options;
		const key = `agent:${id}`;
		try {
			const onClose = () => {
				if (this.#panes.get(id) !== entry) return;
				entry.cancelClose?.();
				this.#panes.delete(id);
				if (this.options.isRunning(id)) this.#dismissed.add(id);
				if (!("get" in workspace)) {
					// Let the pane finish disposing before mounting its replacement.
					queueMicrotask(() => {
						if (generation === this.#generation) this.refill();
					});
				}
			};
			if ("get" in workspace) {
				await workspace.open(
					key,
					id,
					(close, supports, driver) => {
						const mounted = this.options.create(
							id,
							close,
							() => driver.rows,
							() => driver.columns,
							data => driver.writeRaw(data),
							supports,
						);
						entry.protect = mounted.protectedFromAutoClose;
						return mounted;
					},
					onClose,
					!manual,
				);
			} else {
				const opened = workspace.open(
					key,
					(close, rows, columns) => {
						const mounted = this.options.create(id, close, rows, columns);
						entry.protect = mounted.protectedFromAutoClose;
						const petrification = manual ? undefined : signal<number | undefined>(undefined);
						entry.petrification = petrification;
						return {
							...mounted,
							petrification,
							onManualLayout: () => {
								entry.manual = true;
								entry.cancelClose?.();
								entry.cancelClose = undefined;
							},
							dispose: () => {
								try {
									mounted.dispose?.();
								} finally {
									onClose();
								}
							},
						};
					},
					{
						label: id,
						focus: manual,
						minWidth: manual ? 24 : 36,
						minHeight: 6,
						canSplit: manual
							? undefined
							: (target, onlyPane) => {
									if (target === "main") return onlyPane;
									if (!target.startsWith("agent:")) return false;
									const candidate = this.#panes.get(target.slice(6));
									return candidate !== undefined && !candidate.manual && !candidate.protect?.();
								},
					},
				);
				if (!opened) {
					if (!entry.protect) this.#panes.delete(id);
					if (manual) throw new Error("The terminal is too small to open the agent pane");
					return;
				}
			}
			if (!this.options.isRunning(id) && this.#panes.get(id) === entry) this.#scheduleClose(id, entry);
		} catch (error) {
			const active = this.#panes.get(id);
			if (active === entry) this.#panes.delete(id);
			if (manual || generation === this.#generation) throw error;
		}
	}

	#scheduleClose(id: string, pane: AgentPane): void {
		if (pane.manual || !pane.protect || pane.protect() || pane.cancelClose) return;
		const { workspace } = this.options;
		const key = `agent:${id}`;
		const clock = this.options.clock ?? SYSTEM_CLOCK;
		const eligible = () =>
			this.#panes.get(id) === pane && !pane.manual && !pane.protect?.() && !this.options.isRunning(id);
		if (!("isFocused" in workspace)) {
			const unfocusedAndEligible = () => workspace.active() !== key && eligible();
			if (pane.petrification && unfocusedAndEligible()) {
				pane.cancelClose = animatePanePetrification(
					pane.petrification,
					unfocusedAndEligible,
					() => {
						workspace.close(key);
					},
					clock,
				);
			}
			return;
		}
		const focused = () => workspace.isFocused(key);
		const arm = async (): Promise<void> => {
			if ((await focused()) || !eligible() || pane.cancelClose) return;
			pane.cancelClose = clock.setTimeout(() => {
				pane.cancelClose = undefined;
				void Promise.resolve(focused()).then(isFocused => {
					if (!isFocused && eligible()) workspace.close(key);
				}, this.options.error);
			}, CLOSE_GRACE_MS);
		};
		void arm().catch(this.options.error);
	}

	reset(): void {
		this.#generation++;
		const open = [...this.#panes];
		this.#panes.clear();
		this.#running.clear();
		this.#dismissed.clear();
		for (const [id, pane] of open) {
			pane.cancelClose?.();
			this.options.workspace.close(`agent:${id}`);
		}
	}
}
