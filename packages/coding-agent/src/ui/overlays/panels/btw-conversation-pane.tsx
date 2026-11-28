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
	Show,
	onCleanup,
	signal,
	type Signal,
	type Surface,
	untrack,
} from "@oh-my-pi/pi-tui";
import { formatNumber, logger } from "@oh-my-pi/pi-utils";
import type { TspTrayStatus } from "@oh-my-pi/pi-wire";
import { CombinedAutocompleteProvider } from "../../../autocomplete/autocomplete";
import type { KeybindingsManager } from "../../../config/keybindings/keybindings";
import { canonicalKeyId } from "../../../config/keybindings/key-id";
import type { Settings } from "../../../config/settings";
import {
	appFollowUpKeys,
	appToolsExpandKeys,
	listKeyId,
	matchesAnyKey,
	matchesAppInterrupt,
} from "../../../config/keybindings/matchers";
import type { SpaceHoldHandler } from "../../../config/keybindings/space-hold";
import { sanitizeDisplayLine } from "../../../extensibility/inventory/display-text";
import { resolveMarkdownLinkHrefs } from "../../../internal-urls/hyperlink-targets";
import { firstOfKind } from "../../../modes/controllers/selector-views";
import { bindComposerStatus } from "../../../modes/interactive/frame";
import { SessionStatusLine } from "../../../modes/interactive/status-line";
import type { NativeWorkspaceSurface } from "../../../modes/native-workspace/workspace";
import { DEFAULT_WORKING_MESSAGE } from "../../../modes/interactive/working";
import { cfgComposerShape, cfgDisplayShimmer } from "../../../modes/settings";
import { readStatusLineSettings, statusLineSettings } from "../../../modes/status-line-host";
import { materializeImageChipLinks } from "../../../modes/utils/ui-helpers";
import { formatCost } from "../../../modes/view-model/overlays/agent-hub-renderer";
import { compactImageMarkers, formatVisionMarker } from "../../../modes/view-model/prompt/composer-attachments";
import { extractImagePastePathsFromText } from "../../../modes/view-model/prompt/custom-editor";
import { NativePaneScroll } from "../../../modes/view-model/prompt/native-pane-scroll";
import { PanePaste, pastePaneImagePaths } from "../../../modes/view-model/prompt/pane-paste";
import type { AgentSession } from "../../../session/agent-session";
import type { BtwThread } from "../../../session/btw-manager";
import { projectBtwMessages } from "../../../session/ephemeral-conversation";
import { readAgentsPaused } from "../../../session/exit-diagnostics";
import {
	type CompactionQueuedMessage,
	sessionCommandQueue,
	type YieldCompaction,
} from "../../../session/session-command-queue";
import {
	getAssistantMessageLinkTargets,
	type LinkTargetHost,
	refreshAssistantMessageLinkTargets,
} from "../../../session/transcript/link-targets";
import {
	copyToClipboard,
	isClipboardTerminalLocal,
	readClipboardContent,
	readTextFromClipboard,
} from "../../../utils/clipboard";
import { EnhancedPasteController } from "../../../utils/enhanced-paste";
import { getEditorCommand, openInEditor } from "../../../utils/external-editor";
import { htmlToPaste } from "../../../utils/html-paste";
import { ensureSupportedImageInput } from "../../../utils/image-input";
import { imageAttachmentSource } from "../../../utils/image-source";
import { Composer } from "../../composer/composer";
import { queuedLine } from "../../dock/queue";
import { Tray, TrayModel, type TrayAgentItem } from "../../dock/tray";
import { PaneExtensionWidgets } from "../../dock/widgets";
import { WorkingRow, type WorkingSpec } from "../../dock/working";
import { handleTranscriptKey } from "../../keys/transcript";
import { Overlays } from "../../shell/overlays";
import type { StatusFacts } from "../../status/facts";
import { createStatusLine } from "../../status/status-line";
import { UserMessage } from "../../transcript/messages/user-message";
import { SideToolCalls } from "../../transcript/side-tool-calls";
import {
	SideMessage,
	SideReply,
	type SideTranscriptDisplay,
	sideTranscriptDisplay,
} from "../../transcript/side-transcript";
import { HookSelector } from "../pickers/hook-selector";
import { SelectSheet } from "../pickers/select-sheet";
import { TreeSelector } from "../pickers/tree-selector";
import { BtwTopicRail } from "./btw-topic-rail";
import { ActionButton } from "./common";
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
	readonly ansiWorkspace?: AnsiWorkspace;
	readonly writeRaw?: (data: string) => void;
	readonly setTitle?: (title: string) => void;
	readonly isPaneFocused?: () => Promise<boolean>;
	readonly settings: Settings;
	readonly mainSession?: AgentSession;
	readonly nativeSupports?: (kind: string) => boolean;
	readonly editInTerminal?: (run: () => Promise<string | null>) => Promise<string | null>;
	readonly copyText?: (text: string) => Promise<void>;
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
	readonly title: string;
	readonly summary: string;
	finish(approved: boolean): void;
}

interface BtwDraftView {
	readonly thread: BtwThread | undefined;
	readonly composer: Composer;
	readonly paste: PanePaste;
	readonly dispose: () => void;
}

interface DraftPasteTarget {
	readonly cwd: string;
	readonly view: BtwDraftView;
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
	{ name: "queue", description: "Queue a follow-up", argumentHint: "<message>", allowArgs: true },
	{ name: "compact", description: "Compact this BTW thread", argumentHint: "[mode] [focus]", allowArgs: true },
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
	readonly #overlays: Overlays;
	readonly #autocomplete: CombinedAutocompleteProvider;
	readonly #selected;
	readonly #threads;
	readonly #expanded = signal(false);
	readonly #paneFocused = signal(true);
	#focusGeneration = 0;
	readonly #approval = signal<SummaryApproval | undefined>(undefined);
	readonly #menu = signal<{ key: string; active: string } | undefined>(undefined);
	readonly #lifetime = new AbortController();
	readonly #notice = signal<string | undefined>(undefined);
	#pasteGeneration = 0;
	readonly #scroll: NativePaneScroll;
	readonly #enhancedPaste: EnhancedPasteController | undefined;
	#approvalTail = Promise.resolve();
	#mode: "steer" | "followUp" = "steer";
	#draftGeneration = 0;
	#disposed = false;

	get #draftView(): BtwDraftView {
		return this.#activeDraft();
	}

	get #composer(): Composer {
		return this.#draftView.composer;
	}

	constructor(private readonly options: BtwPaneOptions) {
		this.#scroll = new NativePaneScroll(options.nativeSupports, options.keybindings, message =>
			this.#notice.set(message),
		);
		this.#selected = computed(() => {
			options.revision();
			return options.selected()?.key;
		});
		this.#threads = computed(() => {
			options.revision();
			return options.threads();
		});
		this.#autocomplete = new CombinedAutocompleteProvider(COMMANDS, options.cwd);
		this.#activeDraft = signal(this.#createDraft(this.#thread()));
		let rail: BtwTopicRail | undefined;
		this.surface = createSurface(() => {
			if (!options.nativeSupports) {
				rail = new BtwTopicRail({
					rows: options.rows,
					threads: this.#threads,
					selected: this.#selected,
					blocked: () => this.#approval() !== undefined,
					select: key => this.#select(key),
					newThread: () => this.#action("new"),
				});
			}
			effect(() => {
				const key = this.#selected();
				if (key !== undefined) untrack(() => options.loadPresentation(key));
			});
			const tray = options.nativeSupports && new TrayModel();
			if (tray) {
				tray.quiet.set(false);
				tray.onAction = this.#onTrayAction;
				effect(() => {
					if (!this.#supportsTray()) return;
					options.revision();
					const selected = this.#selected();
					tray.items.set(this.#threads().map(thread => this.#trayCard(thread, thread.key === selected)));
				});
				effect(() => {
					if (this.#supportsTray()) this.#menu.set(undefined);
				});
			}
			const nativeTray = tray && <Tray model={tray} />;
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
			const ansiStatus = !options.nativeSupports && (
				<Show when={() => this.#displayed()?.conversation.session ?? options.mainSession}>
					{session => {
						const status = new SessionStatusLine(session, { workspacePane: true });
						onCleanup(() => status.dispose());
						onCleanup(statusLineSettings.listen(session.settings, () => status.reloadSettings()));
						const line = createStatusLine({
							settings: status.settings,
							facts: () => {
								const displayed = this.#displayed();
								const facts = status.facts();
								const hooks = displayed?.conversation.extensionStatuses;
								return {
									...facts,
									sessionName: displayed?.title ?? facts.sessionName,
									hooks: hooks
										? [...hooks].sort(([a], [b]) => a.localeCompare(b)).map(([, text]) => text)
										: facts.hooks,
								};
							},
							placement: () => ({ bar: "none", gap: false, autocomplete: this.#composer.completing() }),
						});
						effect(() => {
							const composer = this.#composer;
							const focused =
								(options.ansiWorkspace?.active() ?? "btw") === "btw" &&
								this.surface.focused() === composer.field;
							composer.setStatus(line.chrome.composerStatus);
							composer.setBorderColor(focused ? "accent" : "muted");
						});
						return line.panel;
					}}
				</Show>
			);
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
					ansiStatus,
					above,
					this.#workingRow,
					() => this.#supportsTray() && this.#paneFocused() && nativeTray,
					() => {
						const approval = this.#approval();
						if (approval) {
							return (
								<HookSelector
									inline
									title={`Send to Main from BTW · ${sanitizeDisplayLine(approval.title)}?\n${approval.summary}`}
									options={["Send", "Deny"]}
									detailViewport={{
										columns: options.columns,
										rows: Math.max(1, Math.min(8, Math.floor(options.rows() / 3))),
									}}
									onSelect={label => approval.finish(label === "Send")}
									onCancel={() => approval.finish(false)}
								/>
							);
						}
						return options.nativeSupports ? <col key="composer">{this.#composer.node}</col> : this.#composer.node;
					},
					below,
				],
				layer: () => this.#overlays.nodes(),
			};
		});
		this.ansiRail = rail;
		this.#overlays = new Overlays({
			focused: this.surface.focused,
			focus: node => this.surface.focus(node),
			fallback: () => (this.#approval.peek() ? null : this.#composer.field),
		});
		this.surface.focus(this.#composer.field);
		if (options.writeRaw) {
			this.#enhancedPaste = new EnhancedPasteController({
				write: options.writeRaw,
				beginPaste: () => {
					const target = this.#capturePasteTarget();
					const release = target.isCurrent() ? target.view.paste.begin() : undefined;
					return {
						isCurrent: target.isCurrent,
						pasteImage: image => target.attach(image).catch(target.showError),
						pasteHtml: html => this.#pasteHtml(html, target),
						pasteNative: async () => {
							if (!isClipboardTerminalLocal() || !target.isCurrent()) return false;
							await this.#readClipboard("smart", target).catch(target.showError);
							return true;
						},
						finish: text => {
							if (text === undefined || !target.isCurrent()) release?.();
							else void this.#pasteText(text, target).catch(target.showError).finally(release);
						},
					};
				},
				pasteText: text => this.#capturePasteTarget().pasteText(text),
				pasteImage: image => {
					const target = this.#capturePasteTarget();
					return target.attach(image).catch(target.showError);
				},
				acceptsHtml: () => this.#acceptsPaste(),
				pasteHtml: html => this.#pasteHtml(html, this.#capturePasteTarget()),
				showStatus: options.showError,
				pasteNative: () => this.#pasteClipboard("smart"),
			});
			queueMicrotask(() => {
				if (!this.#disposed) this.#enhancedPaste?.enable();
			});
		}
		this.ansiRail?.selectionChanged(this.#draftView.thread?.key);
	}

	readonly #thread = (): BtwThread | undefined => {
		this.options.revision();
		return this.options.selected();
	};

	readonly #displayed = (): BtwThread | undefined => {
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
		const text = sanitizeDisplayLine(
			queuedLine((running ? request?.input : undefined) ?? last?.input ?? (hasDraft ? "Draft" : "")),
		);
		const live = conversation.status;
		const model = threadDisplayModel(thread, live?.model.name);
		const usage = live?.stats ?? conversation.committedUsage;
		const tokens = usage.tokens.total ? `${formatNumber(usage.tokens.total)} tok` : undefined;
		const cost = usage.cost ? formatCost(usage.cost) : undefined;
		const frozen = conversation.frozenContext;
		const frozenAt = frozen?.anchorLeafId === undefined ? thread.createdAt : frozen.timestamp;
		const created = new Date(frozenAt);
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
			look: false,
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
			tool: "",
			text,
			added: 0,
			removed: 0,
			callFailed: false,
		};
	}

	readonly #onTrayAction = (action: string, key: string): void => {
		if (!this.#supportsTray() || this.#approval.peek() || this.#overlays.open()) return;
		const thread = this.#threads().find(candidate => candidate.key === key);
		if (!thread) return;
		if (action === "tray.open") {
			this.#select(key);
		} else if (action.startsWith("btw.")) {
			const act = action.slice("btw.".length);
			if (this.#threadActions(thread).some(item => item.id === act)) this.#action(act, thread);
		}
	};

	readonly #nativeFacts = computed((): StatusFacts => {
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
			thinkingLevel: session?.thinkingLevel ?? savedEffort?.thinkingLevel ?? mainSession?.thinkingLevel,
			autoThinking: session?.isAutoThinking ?? mainSession?.isAutoThinking,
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
			cwd: this.options.cwd,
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

	readonly #workingRow = (): JSXNode => {
		const work = this.#working();
		return work && <WorkingRow spec={work.spec} onInterrupt={() => this.options.cancel(work.thread.key)} />;
	};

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
			const paste = new PanePaste();
			const composer = new Composer({
				placeholder: "Ask a side question…",
				hideFocusedPlaceholder: !options.nativeSupports,
				autocomplete: this.#autocomplete,
				deferSubmit: replay => this.#holdPaste(replay),
			});
			if (options.nativeSupports) {
				composer.setNativePlaceholder("Ask a side question…");
				const settings = signal(readStatusLineSettings(options.settings));
				onCleanup(
					statusLineSettings.listen(options.settings, () =>
						settings.set(readStatusLineSettings(options.settings)),
					),
				);
				const shape = () => cfgComposerShape.get(options.settings);
				composer.setShape(shape());
				bindComposerStatus(
					composer,
					{ settings, facts: this.#nativeFacts },
					{ shape, clickable: false, controls: this.#newThreadButton },
				);
			}
			if (isClipboardTerminalLocal()) composer.readClipboard = readTextFromClipboard;
			composer.setSpaceHold(
				options.keybindings.keysFor("app.stt.pushToTalk").map(canonicalKeyId),
				options.dictation?.(composer),
			);
			return {
				thread,
				composer,
				paste,
				dispose: () => {
					paste.reset();
					composer.setSpaceHold([], undefined);
					dispose();
				},
			};
		});
		this.#draftViews.set(thread, view);
		const { composer } = view;
		composer.onSubmit = text => {
			if (this.#draftView === view) this.#submit(text);
		};
		composer.addPasteHandler(paste => {
			if (!paste.text) return this.#pasteClipboard("image");
			const paths = extractImagePastePathsFromText(paste.text, { allowRelativeFile: true });
			if (!paths) return false;
			const target = this.#capturePasteTarget();
			if (!target.isCurrent()) return false;
			const finish = view.paste.begin();
			void pastePaneImagePaths(paths, target.cwd, target).catch(target.showError).finally(finish);
			return true;
		});
		composer.addActionHandler(action => {
			if (action !== "interrupt" || this.#draftView !== view) return false;
			this.#cancelPaste();
			this.#interruptOrClear();
			return true;
		});
		composer.setImageLinkResolver(async images => {
			const manager = thread?.conversation.sessionManager;
			if (!manager) return [];
			const links = await materializeImageChipLinks(images, manager);
			return this.#draftViews.get(thread) === view && thread?.conversation.sessionManager === manager ? links : [];
		});
		this.#loadDraft(view);
		composer.addEditListener(() => {
			if (this.#draftView === view) this.ansiRail?.preview.set(undefined);
			this.#saveDraft(view, false);
		});
		return view;
	}

	#loadDraft({ thread, composer }: BtwDraftView): void {
		composer.setDraft(thread?.draft ?? "", thread?.draftImages);
		if (thread) composer.pendingImageLinks.splice(0, Infinity, ...thread.draftImageLinks);
		composer.relinkImages();
	}

	/** A model change may select a different thread or restore a rejected submission. */
	syncDraft(): void {
		if (this.#disposed) return;
		const thread = this.#thread();
		const previous = this.#draftView;
		if (thread !== previous.thread) {
			this.#notice.set(undefined);
			this.#scroll.request.set(undefined);
			this.#menu.set(undefined);
			this.#draftGeneration++;
			this.#activeDraft.set(this.#draftViews.get(thread) ?? this.#createDraft(thread));
			if (this.surface.focused() === previous.composer.field) this.surface.focus(this.#composer.field);
			this.ansiRail?.selectionChanged(thread?.key);
			this.#saveDraft(previous);
		}
		for (const [topic, view] of this.#draftViews) {
			if (!topic || this.#threads().includes(topic)) continue;
			this.#draftViews.delete(topic);
			view.dispose();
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
		this.#saveDraft(this.#draftView);
	}

	#saveDraft({ thread, composer }: BtwDraftView, persist = true): void {
		if (!thread || !this.#threads().includes(thread)) return;
		const { key } = thread;
		const text = composer.expandedText();
		const { pendingImages, pendingImageLinks } = composer;
		// A saved attachment can exist without a visible marker. Don't compact an unchanged draft just for saving it.
		const unchanged =
			text === thread.draft &&
			pendingImages.length === thread.draftImages.length &&
			pendingImages.every((image, i) => image === thread.draftImages[i]);
		this.options.setDraft(
			key,
			unchanged ? { text, images: pendingImages, imageLinks: pendingImageLinks } : this.#draft(composer, text),
		);
		if (persist) this.options.persistDraft(key);
	}

	#submit(text: string): void {
		this.ansiRail?.preview.set(undefined);
		const view = this.#draftView;
		const { composer, thread } = view;
		const input = this.#draft(composer, text, true);
		const sent = this.options.submit(thread?.key, input, this.#mode);
		if (!sent) {
			composer.setDraft(input.text, input.images);
			composer.pendingImageLinks.splice(0, Infinity, ...input.imageLinks);
			composer.relinkImages();
		} else {
			composer.addToHistory(text);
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
			!this.#menu.peek() &&
			!this.#overlays.open()
		);
	}

	#capturePasteTarget(): DraftPasteTarget {
		const view = this.#draftView;
		const { composer, thread } = view;
		const generation = this.#pasteGeneration;
		const manager = thread?.conversation.sessionManager;
		const acceptsPaste = this.#acceptsPaste();
		const isCurrent = () =>
			acceptsPaste &&
			!this.#disposed &&
			generation === this.#pasteGeneration &&
			this.#draftViews.get(thread) === view &&
			(!thread || (this.#threads().includes(thread) && thread.conversation.sessionManager === manager));
		return {
			cwd: manager?.getCwd() ?? this.options.cwd,
			view,
			isCurrent,
			attach: async (image, sourcePath) => {
				if (!isCurrent()) return;
				const normalized = sourcePath ? image : await ensureSupportedImageInput(image);
				if (!normalized) throw new Error(`Unsupported pasted image format: ${image.mimeType}`);
				const link = sourcePath ?? (manager && (await materializeImageChipLinks([normalized], manager))[0]);
				if (!isCurrent()) return;
				const kind = imageAttachmentSource(normalized)?.kind ?? "image";
				const number = composer.pendingImages.length + 1;
				composer.insertAtom(composer.chipLabel(kind, number), formatVisionMarker(kind, number), {
					kind,
					image: normalized,
					link,
				});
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

	async #pasteText(text: string, target: DraftPasteTarget): Promise<void> {
		const paths = extractImagePastePathsFromText(text, { allowRelativeFile: true });
		if (paths) await pastePaneImagePaths(paths, target.cwd, target);
		else target.pasteText(text);
	}

	async #pasteHtml(html: string, target: DraftPasteTarget): Promise<void> {
		try {
			for (const part of htmlToPaste(html) ?? []) {
				if (!target.isCurrent()) break;
				if (typeof part === "string") target.pasteText(part);
				else await target.attach(part);
			}
		} catch (error) {
			target.showError(error);
		}
	}

	#cancelPaste(): void {
		this.#pasteGeneration++;
		for (const view of this.#draftViews.values()) view.paste.reset();
		this.#enhancedPaste?.cancel();
	}

	#holdPaste(replay: () => void): boolean {
		const view = this.#draftView;
		return view.paste.hold(() => {
			if (!this.#disposed && this.#draftView === view) replay();
		});
	}

	#pasteClipboard(mode: "image" | "smart" | "raw"): boolean {
		const target = this.#capturePasteTarget();
		if (!isClipboardTerminalLocal() || !target.isCurrent()) return false;
		const finish = target.view.paste.begin();
		void this.#readClipboard(mode, target).catch(target.showError).finally(finish);
		return true;
	}

	async #readClipboard(mode: "image" | "smart" | "raw", target: DraftPasteTarget): Promise<void> {
		if (mode === "raw") {
			target.pasteText(await readTextFromClipboard());
			return;
		}
		const { image, text, fileUrls } = await readClipboardContent();
		if (fileUrls.length && (await pastePaneImagePaths(fileUrls, target.cwd, target, "finder"))) return;
		if (image) await target.attach({ type: "image", data: image.data.toBase64(), mimeType: image.mimeType });
		else if (mode === "smart" && text) await this.#pasteText(text, target);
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
					!this.#disposed &&
					generation === this.#draftGeneration &&
					this.#composer.expandedText() === original
				) {
					this.#composer.setCollapsedText(text);
					this.saveDraft();
				}
			},
			error => this.options.showError(`Failed to open external editor: ${String(error)}`),
		);
	}

	async approve(title: string, summary: string, signal?: AbortSignal): Promise<boolean> {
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
			this.#approval.set({ title, summary, finish });
			const selector = this.surface.dock().find(node => node.props().role === "omp.overlay.hook-select");
			this.surface.focus(selector ?? null);
			this.#draftGeneration++;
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
		if (
			!this.#composer.completing() &&
			handleTranscriptKey(key, keybindings, this.options.ansiWorkspace?.transcript(this.surface))
		)
			return true;
		const empty = this.#composer.text().trim() === "" && !this.#composer.completing();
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
		if (keybindings.matches(key, "app.clipboard.pasteTextRaw")) return this.#pasteClipboard("raw");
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
		if (!this.options.ansiWorkspace && empty && this.#scroll.handle(key)) return true;
		this.#notice.set(undefined);
		return false;
	};

	readonly intercept: NonNullable<NativeWorkspaceSurface["intercept"]> = (event, replay) => {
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
		if (event.type === "osc") return this.#enhancedPaste?.handleInput(event.raw) ?? false;
		if (event.type === "key" && event.key.kind !== "release") {
			const { key } = event;
			const { keybindings } = this.options;
			if (
				key.id === "ctrl+c" ||
				key.id === "escape" ||
				keybindings.matches(key, "app.clear") ||
				matchesAppInterrupt(key, keybindings)
			) {
				this.#cancelPaste();
				return this.onKey(key);
			}
		}
		if ((event.type === "key" || event.type === "paste") && this.#acceptsPaste() && this.#holdPaste(replay))
			return true;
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
					queued.push({ id, label, text, action: id ? { kind, text, index, id } : undefined });
				}
			}
		}
		if (queue?.request) {
			const request = queue.request;
			queued.push({ label: "Compaction queued", text: request.text, action: { kind: "compact", request } });
		}
		for (const message of queue?.messages ?? [])
			queued.push({ label: "After compaction", text: message.text, action: { kind: "held", message } });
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
							const item = queued.find(({ id }, index) => (id ?? String(index)) === act);
							if (item?.action && !this.#approval.peek() && !this.#overlays.open())
								this.options.editQueued(thread.key, item.action);
						}}
					>
						{queued.map(({ id, label, text, action }, index) => (
							<row key={id ?? String(index)} gap="sm">
								<text grow={1} truncate="end" text={`${label} · ${queuedLine(text)}`} />
								{action && <PaneButton id={id ?? String(index)} label="Edit" />}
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
			...(thread.turns.at(-1)?.replyText ? [{ id: "copy", label: "Copy answer" }] : []),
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
						initial={initial}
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
		for (const [thread, view] of this.#draftViews) {
			if (thread && view.paste.pending) threads.add(thread);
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
		<For each={source}>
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
	const manager = conversation.sessionManager;
	const linkHost: LinkTargetHost = {
		viewSession: manager,
		resolveAssistantMessageLinkHrefs: hrefs =>
			resolveMarkdownLinkHrefs(hrefs, {
				cwd: manager.getCwd(),
				sessionFile: manager.getSessionFile(),
				settings: session?.settings,
				localProtocolOptions: {
					getArtifactsDir: () => manager.getArtifactsDir(),
					getSessionId: () => manager.getSessionId(),
				},
				skills: session?.skills,
				rules: session?.ttsrManager?.getRules(),
			}),
	};
	const linkTargets = signal(getAssistantMessageLinkTargets(linkHost));
	const onAction = (act: string, text?: string) => props.onAction(thread, act, text);
	let mounted = true;
	let linkTail = Promise.resolve();
	const display = sideTranscriptDisplay(
		() => conversation.extensionRunner,
		() => session?.settings,
		props.expanded,
	);
	const messages = signal<readonly AgentMessage[]>([]);
	const stream = signal<AssistantMessage | undefined>(undefined);
	const eventRevision = signal(0);
	const tools = new SideToolCalls({
		expanded: props.expanded,
		onSessionChange: () => eventRevision.update(value => value + 1),
	});
	tools.bind(session);
	onCleanup(() => {
		mounted = false;
		tools.dispose();
	});
	effect(() => {
		eventRevision();
		// Read the selected thread's revision, but never adopt another thread's session.
		if (props.thread() !== thread || thread.conversation !== conversation || conversation.session !== session) return;
		const projected = projectBtwMessages(manager, session);
		untrack(() =>
			batch(() => {
				const previous = messages();
				if (previous !== projected) {
					const append =
						previous.length <= projected.length &&
						previous.every((message, index) => message === projected[index]);
					if (!append) tools.clearCommitted();
					const resolveLinks: AssistantMessage[] = [];
					for (let i = append ? previous.length : 0; i < projected.length; i++) {
						const message = projected[i]!;
						if (message.role === "assistant") {
							resolveLinks.push(message);
							for (const part of message.content) {
								if (part.type === "toolCall") tools.commit(part, message);
							}
						} else if (message.role === "toolResult") {
							tools.finish(message.toolCallId, message);
						}
					}
					if (resolveLinks.length) {
						linkTail = linkTail
							.then(async () => {
								if (!mounted) return;
								const targets = await refreshAssistantMessageLinkTargets(linkHost, resolveLinks);
								if (mounted) linkTargets.set(targets);
							})
							.catch(error => logger.debug("BTW transcript link resolution failed", { error: String(error) }));
					}
				}
				const live = tools.stream(session?.agent.state.streamMessage ?? thread.request?.streamMessage, projected);
				tools.syncExecution();
				messages.set(projected);
				stream.set(live);
			}),
		);
	});

	const last = computed(() => messages().findLast(message => message.role === "assistant" || message.role === "user"));
	return (
		<>
			<For each={messages}>
				{message => (
					<ThreadMessage
						message={message}
						options={props.options}
						tools={tools}
						display={display}
						linkTargets={linkTargets}
						onAction={onAction}
						canRetry={() => props.canRetry() && thread.phase !== "running" && last() === message}
					/>
				)}
			</For>
			<SideReply
				message={stream}
				tools={tools}
				display={display}
				linkTargets={linkTargets}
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
			}}
		</>
	);
}

function ThreadMessage(props: {
	message: AgentMessage;
	options: BtwPaneOptions;
	tools: SideToolCalls;
	display: SideTranscriptDisplay;
	linkTargets(): ReadonlyMap<string, string>;
	onAction(act: string, text?: string): void;
	canRetry(): boolean;
}): JSXNode {
	const { message } = props;
	if (message.role === "toolResult") return undefined;
	if (message.role === "user") {
		const parts =
			typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
		const images = parts.filter(part => part.type === "image");
		const text = parts.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
		return (
			<UserMessage
				model={{
					text,
					images,
					timestamp: message.timestamp,
					actions: true,
					allowAction: act => act === "copy-message",
					onAction: act => props.onAction(act, text),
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
			linkTargets={props.linkTargets}
			onAction={props.onAction}
			allowAction={act => act === "copy-answer" || act === "copy-error" || (act === "retry" && props.canRetry())}
			hideThinking={props.options.hideThinking}
			proseOnlyThinking={props.options.proseOnlyThinking()}
		/>
	);
}
