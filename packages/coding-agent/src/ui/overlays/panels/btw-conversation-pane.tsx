/** @jsxImportSource @oh-my-pi/pi-tui */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent } from "@oh-my-pi/pi-ai";
import {
	type AnsiWorkspace,
	batch,
	computed,
	createRoot,
	createSurface,
	effect,
	For,
	type JSXNode,
	type KeyEvent,
	onCleanup,
	signal,
	type Signal,
	structural,
	type Surface,
	untrack,
} from "@oh-my-pi/pi-tui";
import { formatNumber, logger } from "@oh-my-pi/pi-utils";
import type { TspTrayStatus } from "@oh-my-pi/pi-wire";
import { legacyTextToRichText, richTextToPlainCopy, richTextToSpans } from "../../../atoms";
import { CombinedAutocompleteProvider } from "../../../autocomplete/autocomplete";
import type { KeybindingsManager } from "../../../config/keybindings/keybindings";
import type { Settings } from "../../../config/settings";
import {
	appFollowUpKeys,
	appToolsExpandKeys,
	listKeyId,
	matchesAnyKey,
	matchesAppInterrupt,
} from "../../../config/keybindings/matchers";
import { canonicalKeyId } from "../../../config/keybindings/key-id";
import type { SpaceHoldHandler } from "../../../config/keybindings/space-hold";
import { firstOfKind } from "../../../modes/controllers/selector-views";
import { SessionStatusLine } from "../../../modes/interactive/status-line";
import { statusLineSettings } from "../../../modes/status-line-host";
import { bindComposerStatus } from "../../../modes/interactive/frame";
import { DEFAULT_WORKING_MESSAGE } from "../../../modes/interactive/working";
import { cfgComposerShape, cfgDisplayShimmer } from "../../../modes/settings";
import type { NativeWorkspaceSurface } from "../../../modes/native-workspace/workspace";
import { formatCost } from "../../../modes/view-model/overlays/agent-hub-renderer";
import { materializeImageChipLinks } from "../../../modes/utils/ui-helpers";
import { compactImageMarkers } from "../../../modes/view-model/prompt/composer-attachments";
import { extractImagePastePathsFromText } from "../../../modes/view-model/prompt/custom-editor";
import { PanePaste, pastePaneImagePaths } from "../../../modes/view-model/prompt/pane-paste";
import { NativePaneScroll } from "../../../modes/view-model/prompt/native-pane-scroll";
import type { AgentSession } from "../../../session/agent-session";
import type { BtwThread } from "../../../session/btw-manager";
import { isCompletedBtwReply, projectBtwMessages } from "../../../session/ephemeral-conversation";
import { readAgentsPaused } from "../../../session/exit-diagnostics";
import {
	type CompactionQueuedMessage,
	sessionCommandQueue,
	type YieldCompaction,
} from "../../../session/session-command-queue";
import { imageContent, userMessageDisplayText } from "../../../session/transcript/transcript-entry";
import { BUILTIN_SLASH_COMMANDS } from "../../../slash-commands/builtin-registry";
import {
	copyToClipboard,
	isClipboardTerminalLocal,
	readClipboardContent,
	readTextFromClipboard,
} from "../../../utils/clipboard";
import { EnhancedPasteController, type EnhancedPasteDelivery } from "../../../utils/enhanced-paste";
import { getEditorCommand, openInEditor } from "../../../utils/external-editor";
import { htmlToPaste } from "../../../utils/html-paste";
import { ensureSupportedImageInput } from "../../../utils/image-input";
import { tagImageAttachmentSource } from "../../../utils/image-source";
import { previewLine, TRUNCATE_LENGTHS } from "../../../utils/render-utils";
import { Composer } from "../../composer/composer";
import { StatusHud, StatusHudModel } from "../../dock/status";
import { Tray, TrayModel, type TrayAgentItem } from "../../dock/tray";
import { PaneExtensionWidgets } from "../../dock/widgets";
import { handleTranscriptKey } from "../../keys/transcript";
import { Overlays } from "../../shell/overlays";
import { createStatusLine } from "../../status/status-line";
import type { WorkingSpec } from "../../dock/working";
import type { StatusFacts } from "../../status/facts";
import { UserMessage } from "../../transcript/messages/user-message";
import { SideTranscriptLinks } from "../../transcript/side-links";
import { SideToolCalls } from "../../transcript/side-tool-calls";
import {
	SideMessage,
	SideReply,
	type SideTranscriptDisplay,
	sideTranscriptDisplay,
} from "../../transcript/side-transcript";
import { HookSelector } from "../pickers/hook-selector";
import { ActionButton } from "./common";
import { BtwTopicRail } from "./btw-topic-rail";
import { TreeSelector } from "../pickers/tree-selector";
import { SelectSheet } from "../pickers/select-sheet";
import { sanitizeDisplayLine } from "../../../extensibility/inventory/display-text";
import "../../styles/messages";
import "../../styles/tools";

export interface BtwPaneDraft {
	readonly text: string;
	readonly images: ImageContent[];
	readonly imageLinks: (string | undefined)[];
}

export type BtwQueueEdit =
	| { kind: "steering" | "followUp"; text: string; index: number; id: string }
	| { kind: "held"; message: CompactionQueuedMessage }
	| { kind: "compact"; request: YieldCompaction };

type BtwPaneOptions = {
	readonly cwd: string;
	readonly rows: () => number;
	readonly columns: () => number;
	readonly writeRaw?: (data: string) => void;
	readonly setTitle?: (title: string) => void;
	readonly isPaneFocused?: () => Promise<boolean>;
	readonly settings: Settings;
	readonly mainSession?: AgentSession;
	/** Presence distinguishes a Tern workspace surface from an ANSI pane. */
	readonly nativeSupports?: (kind: string) => boolean;
	readonly editInTerminal?: (run: () => Promise<string | null>) => Promise<string | null>;
	readonly copyText?: (text: string) => Promise<void>;
	readonly ansiWorkspace?: Pick<AnsiWorkspace, "active" | "transcript">;
	readonly keybindings: KeybindingsManager;
	readonly revision: () => number;
	threads(): readonly BtwThread[];
	selected(): BtwThread | undefined;
	loadPresentation(key: string): void;
	select(key: string): void;
	setDraft(key: string, draft: BtwPaneDraft): void;
	persistDraft(key: string): void;
	submit(key: string | undefined, input: BtwPaneDraft, mode: "steer" | "followUp"): boolean;
	newThread(): void;
	cancel(key: string): void;
	retry(key: string): void;
	dequeue(key: string): void;
	editQueued(key: string, message: BtwQueueEdit): void;
	delete(key: string): void;
	copy(key: string): void;
	canPromote(key: string): boolean;
	promote(key: string): void;
	close(): void;
	showError(error: unknown): void;
	dictation?(target: Composer): SpaceHoldHandler;
	hideThinking(): boolean;
	proseOnlyThinking(): boolean;
};

interface SummaryApproval {
	readonly thread: BtwThread;
	readonly title: string;
	readonly summary: string;
	finish(approved: boolean): void;
}

interface BtwDraftView {
	readonly thread: BtwThread | undefined;
	readonly composer: Composer;
	readonly pasteOrder: PanePaste;
	readonly dispose: () => void;
	loading: boolean;
}

interface BtwPasteTarget {
	readonly cwd: string;
	isCurrent(): boolean;
	attach(image: ImageContent, sourcePath?: string): Promise<void>;
	pasteText(text: string): void;
	showError(error: unknown): void;
}

const COMMANDS = [
	{ name: "new", description: "Start a new durable BTW thread", argumentHint: "[question]", allowArgs: true },
	{ name: "help", description: "List BTW actions" },
	{ name: "stop", description: "Cancel this thread’s reply" },
	{ name: "continue", description: "Continue paused conversations" },
	{ name: "retry", description: "Retry this thread’s last reply" },
	{ name: "tree", description: "Navigate this BTW thread’s history" },
	{
		name: "handoff",
		description: "Confirm sending this conversation to Main",
		argumentHint: "[instruction]",
		allowArgs: true,
	},
	{ name: "promote", description: "Branch this thread into a new Main session" },
	{ name: "delete", description: "Delete this durable thread" },
];

function threadDisplayModel(
	thread: BtwThread,
	liveName: string | undefined,
	branch = liveName === undefined ? thread.conversation.sessionManager.getBranch() : undefined,
): string {
	const saved = branch?.findLast(entry => entry.type === "model_change" && !entry.resolvedModelIsFallback);
	return sanitizeDisplayLine(liveName ?? (saved?.type === "model_change" ? saved.model : thread.model.id));
}

/** The workspace owns this view; its manager owns the conversation and the draft. */
export class BtwConversationPane implements NativeWorkspaceSurface {
	readonly surface: Surface;
	readonly ansiRail: BtwTopicRail | undefined;
	readonly #draftViews = new Map<BtwThread | undefined, BtwDraftView>();
	readonly #activeDraft: Signal<BtwDraftView>;
	readonly #autocomplete: CombinedAutocompleteProvider;
	readonly #overlays: Overlays;
	readonly #selected;
	readonly #threads;
	readonly #statusSettings;
	readonly #expanded = signal(false);
	readonly #paneFocused = signal(true);
	#focusGeneration = 0;
	readonly #approval = signal<SummaryApproval | undefined>(undefined);
	readonly #menu = signal<{ key: string; active: string } | undefined>(undefined);
	readonly #heldQueueIds = new WeakMap<object, number>();
	#heldQueueSeq = 0;
	readonly #lifetime = new AbortController();
	readonly #enhancedPaste?: EnhancedPasteController;
	readonly #notice = signal<string | undefined>(undefined);
	readonly #scroll: NativePaneScroll;
	#approvalTail = Promise.resolve();
	#mode: "steer" | "followUp" = "steer";
	#draftGeneration = 0;
	#disposed = false;

	get #composer(): Composer {
		return this.#activeDraft().composer;
	}

	constructor(private readonly options: BtwPaneOptions) {
		this.#scroll = new NativePaneScroll(options.nativeSupports, options.keybindings, message =>
			this.#notice.set(message),
		);
		this.#statusSettings = signal(statusLineSettings.get(options.settings));
		this.#selected = computed(() => {
			options.revision();
			return options.selected()?.key;
		});
		this.#threads = computed(() => {
			options.revision();
			return options.threads();
		});
		this.#autocomplete = new CombinedAutocompleteProvider(
			[...COMMANDS, ...BUILTIN_SLASH_COMMANDS.filter(cmd => cmd.name === "queue" || cmd.name === "compact")],
			options.cwd,
		);
		this.#activeDraft = signal(this.#createDraft(this.#thread()));
		this.ansiRail = options.nativeSupports
			? undefined
			: new BtwTopicRail({
					rows: options.rows,
					threads: this.#threads,
					selected: this.#selected,
					blocked: () => this.#approval() !== undefined,
					select: key => this.#select(key),
					newThread: () => this.#action("new"),
				});
		this.surface = createSurface(() => {
			onCleanup(statusLineSettings.listen(options.settings, this.#statusSettings.set));
			effect(() => {
				const key = this.#selected();
				if (key !== undefined) untrack(() => options.loadPresentation(key));
			});
			const tray = options.nativeSupports && new TrayModel();
			const status = new StatusHudModel();
			status.onInterrupt = () => {
				const work = this.#working();
				if (work && work.thread === this.#thread()) this.#action("stop", work.thread);
			};
			effect(() => {
				const work = this.#working();
				status.row.set(work && { kind: "working", spec: work.spec });
				tray?.main.set(work ? "working" : "idle");
			});
			const activity = <StatusHud model={status} />;
			if (tray) {
				tray.quiet.set(false);
				tray.onAction = (action, key) => this.#onTrayAction(tray, action, key);
				effect(() => {
					if (!this.#supportsTray()) return;
					options.revision();
					const selected = this.#selected();
					tray.items.set(
						this.#threads()
							.toReversed()
							.map(thread => this.#trayCard(thread, thread.key === selected)),
					);
				});
				effect(() => {
					if (this.#supportsTray()) this.#menu.set(undefined);
				});
				effect(() => status.traySeat.set(this.#supportsTray() && this.#paneFocused() && tray.items().length > 0));
				effect(() => {
					const ref = tray.peek();
					if (ref === undefined) {
						tray.peekDetail.set(undefined);
						return;
					}
					const card = tray.items().find(item => item.ref === ref);
					const thread = this.#threads().find(item => item.key === ref);
					if (!status.traySeat() || !card?.look || !thread) {
						tray.peekAt(undefined);
						return;
					}
					const input = card.status === "running" ? thread.request?.input : undefined;
					const text = input || thread.error || thread.turns.at(-1)?.replyText || "";
					tray.peekDetail.set({ task: previewLine(sanitizeDisplayLine(text), TRUNCATE_LENGTHS.LONG), tail: [] });
				});
			}
			const nativeTray = tray && <Tray model={tray} hub={false} />;
			if (options.setTitle) {
				const title = computed(() => sanitizeDisplayLine(this.#thread()?.title ?? "BTW"));
				effect(() => options.setTitle?.(title()));
			}
			if (options.nativeSupports) {
				effect(() => {
					const thread = this.#thread();
					this.#composer.setState({
						running: thread?.phase === "running" || thread?.conversation.session?.isCompacting,
					});
				});
			}
			const presentation = () => this.#displayed()?.conversation.extensionRunner;
			const size = () => ({ rows: options.rows(), columns: options.columns() });
			const above = <PaneExtensionWidgets runner={presentation} placement="aboveEditor" size={size} />;
			const below = <PaneExtensionWidgets runner={presentation} placement="belowEditor" size={size} />;
			const ansiStatus = !options.nativeSupports && (() => this.#ansiStatus());
			return {
				main: () => {
					const transcript = (
						<ThreadTranscript
							key={this.#displayed()?.key}
							thread={this.#displayed}
							expanded={this.#expanded}
							options={options}
							onAction={this.#onTurnAction}
							canRetry={() => this.#displayed() === this.#thread()}
						/>
					);
					// Scroll requests target a stable native container as the selected topic changes.
					return options.nativeSupports ? (
						<col key="btw-transcript" role="omp.btw.transcript" gap="sm" scroll={this.#scroll.request}>
							{transcript}
						</col>
					) : (
						transcript
					);
				},
				mainScrollScope: options.nativeSupports
					? undefined
					: () => {
							const key = this.#displayed()?.key;
							if (key !== undefined) return { key, preview: this.ansiRail?.preview() === key };
						},
				dock: [
					this.#chrome,
					above,
					ansiStatus,
					() => (status.occupied() || status.traySeat()) && activity,
					() => status.traySeat() && nativeTray,
					() => {
						const approval = this.#approval();
						if (approval) {
							return (
								<HookSelector
									inline
									title={`Send to Main from BTW · ${sanitizeDisplayLine(approval.title)}?\n${approval.summary}`}
									options={["Send", "Deny"]}
									detailViewportRows={Math.max(1, Math.min(8, Math.floor(options.rows() / 3)))}
									onSelect={label => approval.finish(label === "Send")}
									onCancel={() => approval.finish(false)}
								/>
							);
						}
						return this.#composer.node;
					},
					below,
				],
				layer: () => this.#overlays.nodes(),
			};
		});
		this.#overlays = new Overlays({
			focused: this.surface.focused,
			focus: node => this.surface.focus(node),
			fallback: () => (this.#approval.peek() ? null : this.#composer.field),
		});
		this.surface.focus(this.#composer.field);
		if (options.writeRaw) {
			this.#enhancedPaste = new EnhancedPasteController({
				write: options.writeRaw,
				beginPaste: () => this.#beginEnhancedPaste(),
				showStatus: options.showError,
			});
			queueMicrotask(() => {
				if (!this.#disposed) this.#enhancedPaste?.enable();
			});
		}
		this.ansiRail?.selectionChanged(this.#thread()?.key);
	}

	readonly #thread = (): BtwThread | undefined => {
		this.options.revision();
		return this.options.selected();
	};

	readonly #displayed = (): BtwThread | undefined => {
		const approval = this.#approval();
		if (approval) return approval.thread;
		const preview = this.ansiRail?.preview();
		return (
			(preview === undefined ? undefined : this.#threads().find(thread => thread.key === preview)) ?? this.#thread()
		);
	};

	readonly titleDetail = (focused: boolean) => {
		const topic = this.#displayed();
		if (!topic) return [{ t: " · no threads", s: "muted" }];
		const count = this.#threads().length;
		const state =
			topic.phase === "running"
				? "streaming"
				: topic.error
					? "error"
					: this.ansiRail?.preview()
						? "preview"
						: focused
							? "focused"
							: "ready";
		return [
			{
				t: ` · ${count} ${count === 1 ? "thread" : "threads"} · ${topic.title} · ${state}`,
				s: state === "error" ? "error" : "muted",
			},
		];
	};

	#supportsTray(): boolean {
		return this.options.nativeSupports?.("tray") === true;
	}

	#trayCard(thread: BtwThread, current: boolean): TrayAgentItem {
		const { key, conversation, request } = thread;
		const name = sanitizeDisplayLine(thread.title);
		const turns = thread.turns;
		const last = turns.at(-1);
		const hasDraft = Boolean(thread.draft || thread.draftImages.length || thread.draftImageLinks.some(Boolean));
		const running = thread.phase === "running" || conversation.session?.isCompacting === true;
		const failed = thread.phase === "error";
		const status: TspTrayStatus = running ? "running" : failed ? "failed" : last?.replyText ? "done" : "queued";
		const state = running ? "Working" : failed ? "Error" : last?.replyText ? "Ready" : hasDraft ? "Draft" : "Empty";
		const preview = (running ? request?.input : undefined) ?? last?.input ?? (hasDraft ? "Draft" : "");
		const text = sanitizeDisplayLine(richTextToSpans(preview, { singleLine: true })[0]?.t ?? "");
		const live = conversation.status;
		const model = threadDisplayModel(thread, live?.model.name);
		const usage = live?.stats ?? conversation.committedUsage;
		const tokens = usage.tokens.total ? `${formatNumber(usage.tokens.total)} tok` : undefined;
		const cost = usage.cost ? formatCost(usage.cost) : undefined;
		const frozen = conversation.frozenContext;
		const created = new Date(frozen?.anchorLeafId === undefined ? thread.createdAt : frozen.timestamp);
		const today = created.toDateString() === new Date().toDateString();
		const clock = created.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
		const date = today
			? ""
			: `${created.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })} `;
		const start = running ? request?.timestamp : undefined;
		return {
			item: "agent",
			key,
			ref: key,
			name,
			status,
			aria: [name, state, current ? "Current" : undefined, thread.unread ? `${thread.unread} unread` : undefined]
				.filter(Boolean)
				.join(", "),
			title: `${name} · ${state}${frozen ? `\nSees Main up to ${date}${clock}` : ""}`,
			current,
			menu: this.#threadActions(thread).map(action => ({ ...action, id: `btw.${action.id}` })),
			look: Boolean((running && request?.input) || thread.error || last?.replyText),
			why: failed ? sanitizeDisplayLine(thread.error ?? "") : "",
			acted: start ?? last?.timestamp ?? 0,
			waiting: false,
			unread: thread.unread,
			type: "BTW",
			model,
			tools: undefined,
			stats: [tokens, cost].filter(Boolean).join(" · "),
			start,
			duration: undefined,
			openable: true,
			deleteAction: "btw.delete",
			tool: "",
			text,
			added: 0,
			removed: 0,
			callFailed: false,
		};
	}

	#onTrayAction(tray: TrayModel, action: string, key: string): void {
		if (action === "tray.peek" && !key) {
			tray.peekAt(undefined);
			return;
		}
		if (!this.#supportsTray() || !this.#paneFocused.peek() || this.#approval.peek() || this.#overlays.open()) return;
		if (action === "tray.peek") {
			tray.peekAt(key);
			return;
		}
		const thread = this.#threads().find(candidate => candidate.key === key);
		if (!thread) return;
		if (action === "tray.open") {
			tray.peekAt(undefined);
			this.#select(key);
		} else if (action === "tray.stop") {
			if (thread.phase === "running" || thread.conversation.session?.isCompacting) this.#action("stop", thread);
		} else if (action.startsWith("btw.")) {
			const act = action.slice("btw.".length);
			if (this.#threadActions(thread).some(item => item.id === act)) this.#action(act, thread);
		}
	}

	#ansiStatus(): JSXNode {
		const selected = structural(() => this.#displayed()?.conversation.session);
		const live = structural(() => {
			const session = selected();
			if (!session) return undefined;
			const status = new SessionStatusLine(session, { workspacePane: true });
			onCleanup(() => status.dispose());
			onCleanup(statusLineSettings.listen(session.settings, () => status.reloadSettings()));
			return status;
		});
		const line = createStatusLine({
			settings: () => live()?.settings() ?? this.#statusSettings(),
			facts: () => {
				const facts = live()?.facts();
				if (!facts) return this.#threadFacts();
				const displayed = this.#displayed();
				const hooks = displayed?.conversation.extensionStatuses;
				return {
					...facts,
					sessionName: displayed?.title ?? facts.sessionName,
					hooks: hooks ? [...hooks].sort(([a], [b]) => a.localeCompare(b)).map(([, text]) => text) : facts.hooks,
				};
			},
			placement: () => ({ bar: "none", gap: false, autocomplete: this.#composer.completing() }),
		});
		effect(() => {
			const composer = this.#composer;
			composer.setStatus(line.chrome.composerStatus);
			const focused =
				(this.options.ansiWorkspace?.active() ?? "btw") === "btw" && this.surface.focused() === composer.field;
			composer.setBorderColor(focused ? "accent" : "muted");
		});
		return line.panel;
	}

	readonly #threadFacts = computed((): StatusFacts => {
		const thread = this.#displayed();
		const { mainSession } = this.options;
		const conversation = thread?.conversation;
		const live = conversation?.status;
		const session = conversation?.session;
		const model =
			live?.model ?? (thread ? mainSession?.findModel(thread.model.provider, thread.model.id) : mainSession?.model);
		const savedEffort = !live
			? conversation?.sessionManager.getBranch().findLast(entry => entry.type === "thinking_level_change")
			: undefined;
		const stats = live?.stats ?? conversation?.committedUsage;
		const context = live?.stats.contextUsage;
		const window = context?.contextWindow ?? model?.contextWindow ?? 0;
		return {
			model: model
				? {
						id: model.id,
						name: model.name,
						provider: model.provider,
						thinking: model.thinking !== undefined,
						contextWindow: model.contextWindow ?? undefined,
					}
				: thread && {
						...thread.model,
						name: threadDisplayModel(thread, undefined),
						thinking: Boolean(savedEffort),
					},
			thinkingLevel:
				session?.thinkingLevel ??
				savedEffort?.thinkingLevel ??
				(thread?.started ? undefined : mainSession?.thinkingLevel),
			autoThinking: session?.isAutoThinking ?? (thread?.started ? undefined : mainSession?.isAutoThinking),
			autoResolvedLevel: session?.autoResolvedThinkingLevel(),
			sessionName: thread?.started ? thread.title : undefined,
			sessionId: conversation?.sessionManager.getSessionId(),
			usage: {
				input: stats?.tokens.input ?? 0,
				output: stats?.tokens.output ?? 0,
				cacheRead: stats?.tokens.cacheRead ?? 0,
				cacheWrite: stats?.tokens.cacheWrite ?? 0,
				cost: stats?.cost ?? 0,
				premiumRequests: stats?.premiumRequests ?? 0,
			},
			usingSubscription: model
				? ((session ?? mainSession)?.modelRegistry.isUsingSubscription(model) ?? false)
				: false,
			context: { window, tokens: context?.tokens ?? 0, percent: context?.percent ?? (window ? 0 : null) },
			autoCompact: false,
			cwd: conversation?.sessionManager.getCwd() ?? this.options.cwd,
			now: Date.now(),
			subagents: 0,
			jobs: 0,
			activeMs: 0,
			hooks: [...(conversation?.extensionStatuses?.values() ?? [])],
		};
	});

	readonly #working = computed<{ thread: BtwThread; spec: WorkingSpec } | undefined>(previous => {
		const thread = this.#displayed();
		if (!thread) return;
		const session = thread.conversation.session;
		const compacting = session?.isCompacting === true;
		if (!compacting && thread.phase !== "running") return;
		const label = compacting ? "Compacting context…" : DEFAULT_WORKING_MESSAGE;
		const startedAt = thread.request?.timestamp ?? session?.runStartedAt;
		if (
			previous?.thread === thread &&
			previous.spec.label === label &&
			(startedAt === undefined || previous.spec.startedAt === startedAt)
		)
			return previous;
		return {
			thread,
			spec: {
				label,
				startedAt: startedAt ?? Date.now(),
				variant: compacting ? { kind: "compaction" } : undefined,
				interruptKey: this.options.keybindings.keysFor("app.interrupt")[0],
				shimmer: cfgDisplayShimmer.get(session?.settings ?? this.options.settings),
			},
		};
	});

	readonly #newThreadButton = (): JSXNode =>
		this.#paneFocused() &&
		this.#supportsTray() && (
			<button
				key="new-thread"
				text="+"
				title="New BTW thread"
				aria="New BTW thread"
				size="sm"
				variant="quiet"
				actions={{ click: "btw.new" }}
				onAction={action => {
					if (action === "btw.new") this.#action("new");
				}}
			/>
		);

	#draft(composer: Composer, text = composer.expandedText(), take = false): BtwPaneDraft {
		const images = take ? composer.pendingImages.splice(0) : composer.pendingImages;
		const links = take ? composer.pendingImageLinks.splice(0) : composer.pendingImageLinks;
		const compacted = compactImageMarkers(text, images.length);
		const keep = compacted?.keep ?? images.map((_, index) => index);
		return { text: compacted?.text ?? text, images: keep.map(i => images[i]!), imageLinks: keep.map(i => links[i]) };
	}

	#createDraft(thread: BtwThread | undefined): BtwDraftView {
		const { options } = this;
		const view = createRoot<BtwDraftView>(dispose => {
			const pasteOrder = new PanePaste();
			const composer = new Composer({
				placeholder: "Ask a side question…",
				hideFocusedPlaceholder: !options.nativeSupports,
				autocomplete: this.#autocomplete,
			});
			composer.setSpaceHold(
				options.keybindings.keysFor("app.stt.pushToTalk").map(canonicalKeyId),
				options.dictation?.(composer),
			);
			return {
				thread,
				composer,
				pasteOrder,
				loading: false,
				dispose: () => {
					pasteOrder.reset();
					composer.setSpaceHold([], undefined);
					dispose();
				},
			};
		});
		this.#draftViews.set(thread, view);
		const { composer } = view;
		if (options.nativeSupports) {
			composer.setNativePlaceholder("Ask a side question…");
			const shape = () => cfgComposerShape.get(options.settings);
			composer.setShape(shape());
			bindComposerStatus(
				composer,
				{ settings: this.#statusSettings, facts: this.#threadFacts },
				{ shape, clickable: false, controls: this.#newThreadButton },
			);
		}
		composer.setSubmitDeferral(replay => this.#holdDraftInput(view, replay));
		composer.onSubmit = text => {
			if (this.#activeDraft.peek() === view) this.#submit(view, text);
		};
		composer.addPasteHandler(paste => {
			if (this.#activeDraft.peek() !== view) return false;
			if (!paste.text) return this.#pasteClipboard("image");
			const paths = extractImagePastePathsFromText(paste.text, { allowRelativeFile: true });
			return !!paths && this.#startPaste(target => pastePaneImagePaths(paths, target.cwd, target));
		});
		composer.addActionHandler(action => {
			if (action !== "interrupt" || this.#activeDraft.peek() !== view) return false;
			this.#interruptOrClear();
			return true;
		});
		this.#loadDraft(view);
		composer.addEditListener(() => {
			if (this.#activeDraft.peek() === view) this.ansiRail?.preview.set(undefined);
			this.#saveDraft(view, false);
		});
		return view;
	}

	#loadDraft(view: BtwDraftView): void {
		this.#draftGeneration++;
		const { thread, composer } = view;
		view.loading = true;
		try {
			composer.setDraft(thread?.draft ?? "", thread?.draftImages);
			if (thread) composer.pendingImageLinks.splice(0, Infinity, ...thread.draftImageLinks);
			composer.relinkImages();
		} finally {
			view.loading = false;
		}
	}

	/** Replace the visible draft without retargeting reads owned by the previous draft. */
	syncDraft(): void {
		if (this.#disposed) return;
		const thread = this.#thread();
		const previous = this.#activeDraft.peek();
		if (thread !== previous.thread) {
			this.#draftGeneration++;
			this.#notice.set(undefined);
			this.#menu.set(undefined);
			batch(() => {
				this.#overlays.closeAll();
				const next = this.#draftViews.get(thread) ?? this.#createDraft(thread);
				previous.composer.setDisableSubmit(true);
				next.composer.setDisableSubmit(false);
				this.#activeDraft.set(next);
				if (this.surface.focused() === previous.composer.field) this.surface.focus(next.composer.field);
			});
			this.#saveDraft(previous);
			this.ansiRail?.selectionChanged(thread?.key);
		}
		const threads = this.#threads();
		for (const [topic, view] of this.#draftViews) {
			if (topic && !threads.includes(topic)) {
				this.#draftViews.delete(topic);
				view.dispose();
			}
		}
	}

	restoreDraft(key: string): void {
		if (this.#disposed) return;
		const thread = this.#threads().find(thread => thread.key === key);
		const view = thread && this.#draftViews.get(thread);
		if (view) this.#loadDraft(view);
	}

	showTree(
		key: string,
		session: AgentSession,
		onNavigated: (draft?: { text: string; images?: ImageContent[] }) => void,
	): boolean {
		if (this.#disposed || this.#selected() !== key || this.#approval.peek()) return false;
		const manager = session.sessionManager;
		const roots = manager.getTree();
		if (!roots.length) throw new Error("This BTW thread has no entries");
		const current = () =>
			!this.#disposed && this.#thread()?.key === key && this.#thread()?.conversation.session === session;
		const sheet = this.#overlays.show(
			() => (
				<overlay key="btw-tree" page={{ role: "omp.tree" }}>
					<TreeSelector
						roots={roots}
						currentLeafId={manager.getLeafId()}
						terminalHeight={this.options.rows()}
						onCancel={() => sheet.close()}
						onSelect={(id, { summarize }) => {
							sheet.close();
							if (!current()) return;
							void session.navigateTree(id, { summarize, requireIdle: true }).then(
								result => {
									if (result.cancelled) return;
									onNavigated(
										result.editorText === undefined
											? undefined
											: { text: result.editorText, images: result.editorImages },
									);
								},
								error => this.options.showError(error),
							);
						}}
						onLabelChange={(id, label) => {
							if (current()) {
								void Promise.resolve(manager.appendLabelChange(id, label)).catch(error =>
									this.options.showError(error),
								);
							}
						}}
					/>
				</overlay>
			),
			{ focus: root => firstOfKind(root, "picker") },
		);
		return true;
	}
	saveDraft(): void {
		this.#saveDraft(this.#activeDraft.peek());
	}

	#saveDraft({ thread, composer, loading }: BtwDraftView, persist = true): void {
		if (!thread || loading || !this.#threads().includes(thread)) return;
		const text = composer.expandedText();
		const { pendingImages, pendingImageLinks } = composer;
		// Saving an unchanged draft must not drop an attachment without a visible marker.
		const unchanged =
			text === thread.draft &&
			pendingImages.length === thread.draftImages.length &&
			pendingImages.every((image, index) => image === thread.draftImages[index]);
		this.options.setDraft(
			thread.key,
			unchanged
				? { text, images: [...pendingImages], imageLinks: [...pendingImageLinks] }
				: this.#draft(composer, text),
		);
		if (persist) this.options.persistDraft(thread.key);
	}

	#submit(view: BtwDraftView, text: string): void {
		this.ansiRail?.preview.set(undefined);
		const { thread, composer } = view;
		const input = this.#draft(composer, text, true);
		const sent = this.options.submit(thread?.key, input, this.#mode);
		if (sent) composer.addToHistory(text);
		else {
			composer.setDraft(input.text, input.images);
			composer.pendingImageLinks.splice(0, Infinity, ...input.imageLinks);
			composer.relinkImages();
		}
		this.#saveDraft(view, sent);
	}

	#select(key: string): void {
		this.saveDraft();
		this.ansiRail?.preview.set(undefined);
		this.options.select(key);
	}

	readonly onPasteRequest = (): void => {
		this.#pasteClipboard("smart");
	};

	#acceptsPaste(): boolean {
		return (
			!this.#disposed &&
			this.surface.focused() === this.#composer.field &&
			!this.#approval.peek() &&
			!this.#overlays.open()
		);
	}

	#capturePasteTarget(view: BtwDraftView, isPending: () => boolean): BtwPasteTarget {
		const { composer, thread } = view;
		const manager = thread?.conversation.sessionManager;
		const isCurrent = () =>
			isPending() &&
			!this.#disposed &&
			this.#draftViews.get(thread) === view &&
			(!thread || (this.#threads().includes(thread) && thread.conversation.sessionManager === manager));
		return {
			cwd: manager?.getCwd() ?? this.options.cwd,
			isCurrent,
			attach: async (image, sourcePath) => {
				if (!isCurrent()) return;
				const normalized = await ensureSupportedImageInput(image);
				if (!isCurrent()) return;
				if (!normalized) throw new Error(`Unsupported pasted image format: ${image.mimeType}`);
				const attachment = sourcePath ? tagImageAttachmentSource(normalized, sourcePath, "image") : normalized;
				const link = sourcePath ?? (manager && (await materializeImageChipLinks([attachment], manager))[0]);
				if (!isCurrent()) return;
				composer.attachImage(attachment, { link });
				this.#saveDraft(view);
			},
			pasteText: text => {
				if (!isCurrent()) return;
				composer.insertText(text);
				this.#saveDraft(view);
			},
			showError: error => {
				if (isCurrent()) this.options.showError(error);
			},
		};
	}

	async #pasteText(text: string, target: BtwPasteTarget): Promise<void> {
		const paths = extractImagePastePathsFromText(text, { allowRelativeFile: true });
		if (paths) await pastePaneImagePaths(paths, target.cwd, target);
		else target.pasteText(text);
	}

	async #readClipboard(mode: "image" | "smart" | "raw", target: BtwPasteTarget, ready?: Promise<void>): Promise<void> {
		if (mode === "raw") {
			const text = await readTextFromClipboard();
			if (text) target.pasteText(text);
			return;
		}
		const { fileUrls, image, text } = await readClipboardContent();
		if (ready) await ready;
		if (!target.isCurrent()) return;
		if (fileUrls.length && (await pastePaneImagePaths(fileUrls, target.cwd, target, "finder"))) return;
		if (image) await target.attach({ type: "image", data: image.data.toBase64(), mimeType: image.mimeType });
		else if (mode === "smart" && text) await this.#pasteText(text, target);
	}

	#startPaste(work: (target: BtwPasteTarget) => Promise<unknown>): boolean {
		if (!this.#acceptsPaste()) return false;
		const view = this.#activeDraft.peek();
		const { ready, isPending, finish } = view.pasteOrder.begin();
		const target = this.#capturePasteTarget(view, isPending);
		void (async () => {
			if (ready) await ready;
			if (target.isCurrent()) await work(target);
		})()
			.catch(target.showError)
			.finally(finish);
		return true;
	}

	#pasteClipboard(mode: "image" | "smart" | "raw"): boolean {
		return isClipboardTerminalLocal() && this.#startPaste(target => this.#readClipboard(mode, target));
	}

	#beginEnhancedPaste(): EnhancedPasteDelivery | undefined {
		if (!this.#acceptsPaste()) return undefined;
		const view = this.#activeDraft.peek();
		const reservation = view.pasteOrder.begin();
		const target = this.#capturePasteTarget(view, reservation.isPending);
		return {
			...reservation,
			acceptsHtml: true,
			isCurrent: target.isCurrent,
			pasteText: text => this.#pasteText(text, target),
			async pasteImage(pending) {
				const image = await pending;
				if (image) await target.attach(image);
			},
			async pasteHtml(html) {
				for (const part of htmlToPaste(html) ?? []) {
					if (!target.isCurrent()) break;
					if (typeof part === "string") target.pasteText(part);
					else await target.attach(part);
				}
			},
			pasteNative: async () => {
				if (!isClipboardTerminalLocal()) return false;
				await this.#readClipboard("smart", target, reservation.ready);
				return true;
			},
		};
	}

	#cancelPaste(): void {
		for (const view of this.#draftViews.values()) view.pasteOrder.reset();
		this.#enhancedPaste?.cancel();
	}

	#copy(text: string): void {
		if (text) void (this.options.copyText ?? copyToClipboard)(text).catch(this.options.showError);
	}

	readonly #onTurnAction = (thread: BtwThread, act: string, text?: string): void => {
		if (this.#disposed || this.#approval.peek() || this.#overlays.open() || this.#displayed() !== thread) return;
		if (act === "retry") {
			if (this.#thread() === thread) this.options.retry(thread.key);
		} else if (text !== undefined) this.#copy(text);
	};

	#interruptOrClear(closeWhenIdle = false): void {
		this.#cancelPaste();
		const thread = this.#thread();
		const session = thread?.conversation.session;
		if (
			thread &&
			(thread.phase === "running" || session?.isCompacting || session?.isRetrying || session?.hasInterruptibleInput)
		) {
			this.ansiRail?.clearHover();
			this.options.cancel(thread.key);
		} else if (!closeWhenIdle) {
			this.#composer.clearDraft();
			this.saveDraft();
		} else if (!this.ansiRail?.dismiss()) this.options.close();
	}

	#editDraftExternally(edit: NonNullable<BtwPaneOptions["editInTerminal"]>): void {
		const command = getEditorCommand();
		if (!command) {
			this.options.showError("No editor configured. Set $VISUAL or $EDITOR.");
			return;
		}
		const generation = this.#draftGeneration;
		const original = this.#composer.expandedText();
		void edit(() => openInEditor(command, original, { extension: ".omp.md" })).then(
			text => {
				if (
					text !== null &&
					text !== original &&
					!this.#disposed &&
					generation === this.#draftGeneration &&
					this.#composer.expandedText() === original
				) {
					const composer = this.#composer;
					composer.setRichText(
						legacyTextToRichText(text, {
							imageCount: composer.pendingImages.length,
							imageLinks: composer.pendingImageLinks,
						}),
					);
					this.saveDraft();
				}
			},
			error => this.options.showError(`Failed to open external editor: ${String(error)}`),
		);
	}

	#holdDraftInput(view: BtwDraftView, replay: () => void): boolean {
		return view.pasteOrder.hold(() => {
			if (!this.#disposed && this.#activeDraft.peek() === view) replay();
		});
	}

	async approve(thread: BtwThread, summary: string, signal?: AbortSignal): Promise<boolean> {
		const lifetime = this.#lifetime.signal;
		const cancel = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
		const previous = this.#approvalTail;
		const finished = Promise.withResolvers<void>();
		this.#approvalTail = finished.promise;
		try {
			await previous;
			if (cancel.aborted) return false;
			const answer = Promise.withResolvers<boolean>();
			const finish = (approved: boolean) => {
				if (this.#approval.peek()?.finish !== finish) return;
				cancel.removeEventListener("abort", deny);
				this.#approval.set(undefined);
				if (!this.#disposed) this.surface.focus(this.#composer.field);
				answer.resolve(approved);
			};
			const deny = () => finish(false);
			cancel.addEventListener("abort", deny, { once: true });
			this.ansiRail?.clearHover();
			this.#menu.set(undefined);
			this.#overlays.closeAll();
			this.#approval.set({ thread, title: thread.title, summary, finish });
			const selector = this.surface.dock().find(node => node.props().role === "omp.overlay.hook-select");
			this.surface.focus(selector ?? null);
			this.#cancelPaste();
			return await answer.promise;
		} finally {
			finished.resolve();
		}
	}

	readonly onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		const approval = this.#approval.peek();
		if (approval) {
			if (key.afterPaste) return true;
			if (matchesAppInterrupt(key, this.options.keybindings)) {
				if (key.kind === "press") approval.finish(false);
				return true;
			}
			return key.kind !== "press" && listKeyId(key, this.options.keybindings) === "enter";
		}
		if (this.#overlays.open()) return false;
		const { keybindings } = this.options;
		const thread = this.#thread();
		const menu = this.#menu.peek();
		if (thread && menu?.key === thread.key) {
			const actions = this.#threadActions(thread);
			const current = Math.max(
				0,
				actions.findIndex(action => action.id === menu.active),
			);
			const command = listKeyId(key, keybindings);
			if (command === "escape") this.#menu.set(undefined);
			else if (command === "enter" && key.kind === "press" && !key.afterPaste) this.#action(actions[current]!.id);
			else if (command === "up" || command === "down") {
				const next = (current + actions.length + (command === "up" ? -1 : 1)) % actions.length;
				this.#menu.set({ ...menu, active: actions[next]!.id });
			}
			return true;
		}
		const empty =
			!this.#composer.text().trim() && this.#composer.pendingImages.length === 0 && !this.#composer.completing();
		if (
			!this.#composer.completing() &&
			handleTranscriptKey(key, keybindings, this.options.ansiWorkspace?.transcript(this.surface))
		) {
			return true;
		}
		if (keybindings.matches(key, "app.message.dequeue")) {
			const session = thread?.conversation.session;
			const queue = session && sessionCommandQueue(session);
			if (
				!empty ||
				!this.options.nativeSupports ||
				key.id !== "shift+up" ||
				session?.queuedMessageCount ||
				queue?.request ||
				queue?.messages.length
			) {
				if (thread) this.options.dequeue(thread.key);
				return true;
			}
		}
		if (this.options.nativeSupports && key.id === "ctrl+enter") {
			this.#composer.insertText("\n");
			return true;
		}
		if (keybindings.matches(key, "app.clear")) {
			this.#interruptOrClear();
			return true;
		}
		if (keybindings.matches(key, "app.retry")) {
			if (thread) this.options.retry(thread.key);
			return true;
		}
		if (keybindings.matches(key, "app.clipboard.copyPrompt")) {
			this.#copy(this.#composer.expandedText());
			return true;
		}
		if (keybindings.matches(key, "app.clipboard.copyLine")) {
			const text = this.#composer.text();
			const cursor = this.#composer.cursor();
			const start = cursor === 0 ? 0 : text.lastIndexOf("\n", cursor - 1) + 1;
			const end = text.indexOf("\n", cursor);
			this.#copy(text.slice(start, end === -1 ? text.length : end));
			return true;
		}
		const edit = this.options.editInTerminal;
		if (!this.options.nativeSupports && edit && keybindings.matches(key, "app.editor.external")) {
			this.#editDraftExternally(edit);
			return true;
		}
		if (matchesAnyKey(key, appFollowUpKeys(keybindings))) {
			this.#mode = "followUp";
			try {
				this.#composer.submit();
			} finally {
				this.#mode = "steer";
			}
			return true;
		}
		if (matchesAnyKey(key, appToolsExpandKeys(keybindings))) {
			this.#expanded.set(!this.#expanded.peek());
			return true;
		}
		if (
			matchesAppInterrupt(key, keybindings) &&
			!this.#composer.vimConsumesEscape() &&
			!this.#composer.completing()
		) {
			this.#interruptOrClear(true);
			return true;
		}
		switch (key.id) {
			case "alt+t":
				this.#action("threads");
				return true;
			case "alt+enter":
				if (thread) this.options.promote(thread.key);
				return true;
			case "alt+shift+d":
				if (thread) this.options.delete(thread.key);
				return true;
			case "alt+c":
				if (thread) this.options.copy(thread.key);
				return true;
			case "tab":
			case "shift+tab": {
				if (this.#composer.text() !== "" || this.#composer.completing()) return false;
				const threads = this.#threads();
				const selected = threads.findIndex(item => item.key === thread?.key);
				const next = threads[(selected + threads.length + (key.id === "tab" ? 1 : -1)) % threads.length];
				if (!next || next === thread) return false;
				this.#select(next.key);
				return true;
			}
		}
		if (keybindings.matches(key, "app.clipboard.pasteImage")) return this.#pasteClipboard("smart");
		if (keybindings.matches(key, "app.clipboard.pasteTextRaw")) return this.#pasteClipboard("raw");
		if (empty && this.#scroll.handle(key)) return true;
		this.#notice.set(undefined);
		return false;
	};

	readonly intercept: NonNullable<NativeWorkspaceSurface["intercept"]> = (event, replay) => {
		if (event.type === "osc") return this.#enhancedPaste?.handleInput(event.raw) ?? false;
		if (event.type === "key" && event.key.kind !== "release") {
			const { key } = event;
			const { keybindings } = this.options;
			if (
				key.id === "escape" ||
				key.id === "ctrl+c" ||
				keybindings.matches(key, "app.clear") ||
				matchesAppInterrupt(key, keybindings)
			) {
				this.#cancelPaste();
				return this.onKey(key);
			}
		}
		if (
			(event.type === "key" || event.type === "paste") &&
			this.#acceptsPaste() &&
			this.#holdDraftInput(this.#activeDraft.peek(), replay)
		)
			return true;
		if (event.type === "focus") {
			const generation = ++this.#focusGeneration;
			if (event.focused || !this.options.isPaneFocused) {
				this.#paneFocused.set(event.focused);
			} else {
				// Tern blurs terminal input for tray keyboard navigation, and sends the blur
				// before publishing a pane switch. Read the pane focus after that frame.
				void Bun.sleep(50)
					.then(this.options.isPaneFocused)
					.then(
						focused => {
							if (generation === this.#focusGeneration && !this.#disposed) this.#paneFocused.set(focused);
						},
						error => logger.debug("Could not resolve BTW pane focus", { error: String(error) }),
					);
			}
		}
		if (event.type === "key") return this.onKey(event.key);
		return event.type === "paste" && (this.#approval.peek() !== undefined || this.#menu.peek() !== undefined);
	};

	readonly #chrome = (): JSXNode => {
		const thread = this.#thread();
		const session = thread?.conversation.session;
		const queue = session && sessionCommandQueue(session);
		const pending = session?.getQueuedMessages();
		const queued: { id?: string; label: string; text: string; action?: BtwQueueEdit }[] = [];
		if (pending && session) {
			const ids = session.getQueuedMessageEditIds();
			for (const kind of ["steering", "followUp"] as const) {
				const label = kind === "steering" ? "Steering" : "After yield";
				for (const [index, text] of pending[kind].entries()) {
					const id = ids[kind][index];
					queued.push({
						id: id && `${session.instanceKey}/${id}`,
						label,
						text,
						action: id ? { kind, text, index, id } : undefined,
					});
				}
			}
		}
		const heldId = (entry: object) => {
			let id = this.#heldQueueIds.get(entry);
			if (id === undefined) {
				id = ++this.#heldQueueSeq;
				this.#heldQueueIds.set(entry, id);
			}
			return `${session?.instanceKey}/held:${id}`;
		};
		if (queue?.request) {
			const request = queue.request;
			queued.push({
				id: heldId(request),
				label: "Compaction queued",
				text: request.text,
				action: { kind: "compact", request },
			});
		}
		for (const message of queue?.messages ?? []) {
			if (message === queue?.drainingMessage) continue;
			queued.push({
				id: heldId(message),
				label: "After compaction",
				text: message.text,
				action: { kind: "held", message },
			});
		}
		return (
			<col key="btw-actions" gap="xs" onAction={act => this.#action(act)} role="omp.btw.workspace">
				{() => {
					const notice = this.#notice();
					return notice && <text key="btw-notice" tone="warning" text={notice} />;
				}}
				{thread && queued.length > 0 && (
					<col
						role="omp.btw.queue"
						onAction={act => {
							const item = queued.find(({ id }) => id === act);
							if (item?.action && !this.#approval.peek() && !this.#overlays.open())
								this.options.editQueued(thread.key, item.action);
						}}
					>
						{queued.map(({ id, label, text, action }, index) => (
							<row key={id ?? String(index)} gap="sm">
								<text
									grow={1}
									truncate="end"
									spans={richTextToSpans(`${label} · ${text}`, { singleLine: true })}
								/>
								{action && id && <PaneButton id={id} label="Edit" />}
							</row>
						))}
					</col>
				)}
				{this.options.nativeSupports && this.#paneFocused() && !this.#supportsTray() && (
					<row gap="sm" wrap>
						<text
							grow={1}
							truncate="end"
							text={() => {
								const displayed = this.#displayed();
								return displayed ? `BTW · ${sanitizeDisplayLine(displayed.title)}` : "BTW";
							}}
						/>
						<PaneButton id="threads" label="Threads" />
						<PaneButton id="new" label="New" />
						{thread &&
							(this.options.nativeSupports("menu") ? (
								this.#nativeActions(thread)
							) : (
								<ActionButton id="more" label="···" title="Thread actions" />
							))}
						<PaneButton id="close" label="Close" />
					</row>
				)}
			</col>
		);
	};

	#nativeActions(thread: BtwThread): JSXNode {
		const { key } = thread;
		const actions = this.#threadActions(thread);
		return (
			<menu
				key={`actions:${key}`}
				role="omp.btw.actions"
				title="Thread actions"
				align="end"
				size="sm"
				items={actions}
				open={() => this.#menu()?.key === key}
				active={() => {
					const menu = this.#menu();
					if (menu?.key !== key) return undefined;
					return actions.find(action => action.id === menu.active)?.id ?? actions[0]!.id;
				}}
				onToggle={collapsed => {
					if (this.#selected() !== key || this.#approval.peek() || this.#overlays.open()) return;
					this.#menu.set(collapsed ? undefined : { key, active: actions[0]!.id });
				}}
				onAction={act => {
					if (this.#selected() === key && actions.some(action => action.id === act)) this.#action(act);
				}}
			/>
		);
	}

	#threadActions(thread: BtwThread): { id: string; label: string; danger?: boolean }[] {
		return [
			...(thread.phase === "running" || thread.conversation.session?.isCompacting
				? [{ id: "stop", label: "Stop" }]
				: []),
			...(thread.copyText ? [{ id: "copy", label: "Copy answer" }] : []),
			...(this.options.canPromote(thread.key) ? [{ id: "promote", label: "Promote" }] : []),
			{ id: "delete", label: "Delete thread", danger: true },
		];
	}

	#showPicker(kind: "threads" | "actions"): void {
		const thread = this.#thread();
		const initial = kind === "threads" ? thread?.key : undefined;
		const title = kind === "threads" ? "BTW threads" : "Thread actions";
		const items = () =>
			kind === "threads"
				? this.#threads().map(topic => ({
						id: topic.key,
						label: sanitizeDisplayLine(topic.title),
						detail:
							[
								topic.phase === "running" ? "Replying" : topic.phase === "error" ? "Error" : undefined,
								topic.unread ? `${topic.unread} unread` : undefined,
								topic.draft || topic.draftImages.length || topic.draftImageLinks.some(Boolean)
									? "Draft"
									: undefined,
							]
								.filter(Boolean)
								.join(" · ") || undefined,
					}))
				: this.#thread()?.key === thread?.key && thread
					? this.#threadActions(thread)
					: [];
		const sheet = this.#overlays.show(
			() => (
				<overlay key={`btw-${kind}`} role={`omp.btw.${kind}`} size="sm" modal>
					<SelectSheet
						title={title}
						noun={kind === "threads" ? "threads" : undefined}
						searchable={kind === "threads"}
						items={items}
						current={initial === undefined ? undefined : [initial]}
						onCancel={() => sheet.close()}
						onPick={id => {
							sheet.close();
							if (kind === "threads") this.#select(id);
							else if (this.#thread()?.key === thread?.key) this.#action(id);
						}}
					/>
				</overlay>
			),
			{ focus: root => firstOfKind(root, "picker") },
		);
	}

	#action(act: string, thread = this.#thread()): void {
		if (this.#approval.peek() || this.#overlays.open()) return;
		this.#menu.set(undefined);
		switch (act) {
			case "threads":
				if (this.ansiRail) this.ansiRail.toggle();
				else this.#showPicker("threads");
				break;
			case "more":
				this.#showPicker("actions");
				break;
			case "new":
				this.ansiRail?.preview.set(undefined);
				this.saveDraft();
				this.options.newThread();
				break;
			case "stop":
				if (thread) this.options.cancel(thread.key);
				break;
			case "copy":
				if (thread) this.options.copy(thread.key);
				break;
			case "promote":
				if (thread) this.options.promote(thread.key);
				break;
			case "delete":
				if (thread) this.options.delete(thread.key);
				break;
			case "close":
				this.options.close();
				break;
		}
	}

	pendingPasteThreads(): ReadonlySet<BtwThread> {
		const threads = new Set<BtwThread>();
		for (const { thread, pasteOrder } of this.#draftViews.values()) {
			if (thread && pasteOrder.pending) threads.add(thread);
		}
		return threads;
	}

	readonly dispose = (): void => {
		if (this.#disposed) return;
		this.saveDraft();
		this.#disposed = true;
		for (const view of this.#draftViews.values()) view.dispose();
		this.#draftViews.clear();
		this.#enhancedPaste?.disable();
		this.#lifetime.abort();
		this.ansiRail?.dispose();
		this.#overlays.closeAll();
	};
}

function PaneButton(props: { id: string; label: string }): JSXNode {
	return <ActionButton id={props.id} label={props.label} title={props.label} />;
}

interface BtwTranscriptSource {
	readonly thread: BtwThread;
	readonly conversation: BtwThread["conversation"];
	readonly session: AgentSession | undefined;
}

function ThreadTranscript(props: {
	thread(): BtwThread | undefined;
	expanded(): boolean;
	options: BtwPaneOptions;
	onAction(thread: BtwThread, act: string, text?: string): void;
	canRetry(): boolean;
	key?: string;
}): JSXNode {
	const source = computed<readonly BtwTranscriptSource[]>(previous => {
		const thread = props.thread();
		if (!thread) return [];
		const { conversation } = thread;
		const session = conversation.session;
		const old = previous?.[0];
		if (previous && old?.thread === thread && old.conversation === conversation && old.session === session)
			return previous;
		return [{ thread, conversation, session }];
	});
	return (
		<For
			each={source}
			fallback={
				!props.options.nativeSupports && (
					<text spans={[{ t: " Ask a side question without interrupting Main.", s: "dim" }]} />
				)
			}
		>
			{current => (
				<ThreadTranscriptBody
					source={current}
					thread={props.thread}
					options={props.options}
					onAction={props.onAction}
					canRetry={props.canRetry}
					expanded={props.expanded}
				/>
			)}
		</For>
	);
}

function ThreadTranscriptBody(props: {
	source: BtwTranscriptSource;
	thread(): BtwThread | undefined;
	expanded(): boolean;
	options: BtwPaneOptions;
	onAction(thread: BtwThread, act: string, text?: string): void;
	canRetry(): boolean;
}): JSXNode {
	const { thread, conversation, session } = props.source;
	const onAction = (act: string, text?: string) => props.onAction(thread, act, text);
	const display = sideTranscriptDisplay(
		() => conversation.extensionRunner,
		() => session?.settings,
		props.expanded,
		() => session?.obfuscator,
	);
	const messages = signal<readonly AgentMessage[]>([]);
	const stream = signal<AssistantMessage | undefined>(undefined);
	const links = new SideTranscriptLinks();
	links.bind(session ?? thread.key, conversation.sessionManager.getCwd());
	onCleanup(() => links.dispose());
	const eventRevision = signal(0);
	const tools = new SideToolCalls({
		expanded: props.expanded,
		onSessionChange: () => eventRevision.update(value => value + 1),
	});
	tools.bind(session);
	onCleanup(() => tools.dispose());
	effect(() => {
		eventRevision();
		// Read the selected thread's revision, but never adopt another thread's session.
		if (props.thread() !== thread || thread.conversation !== conversation || conversation.session !== session) return;
		const projected = projectBtwMessages(conversation.sessionManager, session);
		untrack(() =>
			batch(() => {
				const previous = messages();
				if (previous !== projected) {
					const append =
						previous.length <= projected.length &&
						previous.every((message, index) => message === projected[index]);
					if (!append) tools.clearCommitted();
					for (let i = append ? previous.length : 0; i < projected.length; i++) {
						const message = projected[i]!;
						if (message.role === "assistant") {
							links.add(message);
							for (const part of message.content) {
								if (part.type === "toolCall") tools.commit(part, message);
							}
						} else if (message.role === "toolResult") {
							tools.finish(message.toolCallId, message);
						}
					}
				}
				const live = tools.stream(session?.agent.state.streamMessage ?? thread.request?.streamMessage, projected);
				if (live && live !== stream()) links.add(live);
				links.flush();
				tools.syncExecution();
				messages.set(projected);
				stream.set(live);
			}),
		);
	});

	const last = computed(() => messages().findLast(message => message.role === "assistant" || message.role === "user"));
	return (
		<>
			{() =>
				!messages().length &&
				!props.options.nativeSupports && (
					<text spans={[{ t: " Start this conversation with a question.", s: "dim" }]} />
				)
			}
			<For each={messages}>
				{message => (
					<ThreadMessage
						message={message}
						options={props.options}
						tools={tools}
						links={links}
						display={display}
						onAction={onAction}
						canRetry={() => props.canRetry() && thread.phase !== "running" && last() === message}
					/>
				)}
			</For>
			<SideReply
				message={stream}
				tools={tools}
				display={display}
				linkTargets={links.targets}
				live
				hideThinking={props.options.hideThinking}
				proseOnlyThinking={props.options.proseOnlyThinking()}
			/>
			{() => {
				const thread = props.thread();
				if (thread !== props.source.thread || thread.conversation !== conversation) return undefined;
				const final = last();
				if (thread.error && !(final?.role === "assistant" && final.stopReason === "error")) {
					const error = thread.error;
					return (
						<card
							key="btw-error"
							role="omp.error"
							tone="error"
							onAction={act => {
								if (act === "retry" && props.canRetry()) onAction(act);
								else if (act === "copy-error") onAction(act, error);
							}}
						>
							<text text={error} tone="error" wrap="word" />
							<row gap="sm" role="omp.error.actions">
								{props.canRetry() && <PaneButton id="retry" label="Retry" />}
								<PaneButton id="copy-error" label="Copy error" />
							</row>
						</card>
					);
				}
				if (readAgentsPaused(thread.conversation.sessionManager.getBranch()))
					return <text text="BTW thread paused · /continue to resume" tone="muted" />;
				if (
					final?.role === "assistant" &&
					final.stopReason === "aborted" &&
					thread.phase !== "running" &&
					props.canRetry()
				) {
					return (
						<row role="omp.error.actions" onAction={act => onAction(act)}>
							<PaneButton id="retry" label="Retry" />
						</row>
					);
				}
			}}
		</>
	);
}

function ThreadMessage(props: {
	message: AgentMessage;
	options: BtwPaneOptions;
	tools: SideToolCalls;
	display: SideTranscriptDisplay;
	links: SideTranscriptLinks;
	onAction(act: string, text?: string): void;
	canRetry(): boolean;
}): JSXNode {
	const { message } = props;
	if (message.role === "toolResult") return undefined;
	if (message.role === "user") {
		const images = imageContent(message.content);
		const richText =
			message.richText ??
			legacyTextToRichText(userMessageDisplayText(message.content, "\n"), { imageCount: images.length });
		return (
			<UserMessage
				model={{
					richText,
					images,
					timestamp: message.timestamp,
					actions: true,
					allowAction: act => act === "copy-message",
					onAction: act => props.onAction(act, richTextToPlainCopy(richText)),
				}}
			/>
		);
	}
	if (message.role !== "assistant") return <SideMessage message={message} display={props.display} />;
	return (
		<SideReply
			message={() => message}
			tools={props.tools}
			display={props.display}
			linkTargets={props.links.targets}
			onAction={props.onAction}
			allowAction={act =>
				(act === "copy-answer" && isCompletedBtwReply(message)) ||
				act === "copy-error" ||
				(act === "retry" && props.canRetry())
			}
			hideThinking={props.options.hideThinking}
			proseOnlyThinking={props.options.proseOnlyThinking()}
		/>
	);
}
