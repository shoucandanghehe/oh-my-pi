import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { signal } from "@oh-my-pi/pi-tui";
import { logger } from "@oh-my-pi/pi-utils";
import { extractUriScheme } from "../../internal-urls";
import { resolveMarkdownLinkHrefs } from "../../internal-urls/hyperlink-targets";
import type { AgentViewSession } from "../../session/agent-session-handle";
import { type LinkTargetHost, refreshAssistantMessageLinkTargets } from "../../session/transcript/link-targets";

interface Source extends LinkTargetHost {
	readonly owner: AgentViewSession | string;
	readonly pending: Set<AssistantMessage>;
	running: boolean;
}

/** A pane's link cache belongs to one live session or saved transcript, never to the focused host. */
export class SideTranscriptLinks {
	readonly cwd = signal<string | undefined>(undefined);
	readonly targets = signal<ReadonlyMap<string, string>>(new Map());
	#source: Source | undefined;

	bind(owner: AgentViewSession | string | undefined, cwd: string | undefined): boolean {
		if (typeof cwd !== "string" || !path.isAbsolute(cwd)) {
			cwd = undefined;
			owner = undefined;
		}
		if (this.#source?.owner === owner && this.cwd.peek() === cwd) return false;
		this.cwd.set(cwd);
		this.targets.set(new Map());
		this.#source =
			owner && cwd
				? {
						owner,
						viewSession: {},
						pending: new Set(),
						running: false,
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
					}
				: undefined;
		return true;
	}

	add(message: AssistantMessage): void {
		this.#source?.pending.add(message);
	}

	/** Serialize updates to the same cache; a rebind retires both the batch and its queued work. */
	flush(): void {
		const source = this.#source;
		if (!source || source.running || source.pending.size === 0) return;
		const messages = [...source.pending];
		source.pending.clear();
		source.running = true;
		void refreshAssistantMessageLinkTargets(source, messages)
			.then(targets => {
				if (this.#source === source) this.targets.set(targets);
			})
			.catch(error => logger.debug("side transcript: link resolution failed", { error: String(error) }))
			.finally(() => {
				source.running = false;
				if (this.#source === source) this.flush();
			});
	}

	dispose(): void {
		this.#source = undefined;
	}
}
