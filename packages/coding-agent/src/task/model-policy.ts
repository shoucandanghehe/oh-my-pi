import type { Model } from "@oh-my-pi/pi-ai";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { isRecord, prompt, sanitizeText, untilAborted } from "@oh-my-pi/pi-utils";
import {
	resolveConfiguredModelPatterns,
	resolveExplicitModelRole,
	resolveModelOverride,
} from "../config/model-resolver";
import modelRoleDescription from "../prompts/agents/model-role.md" with { type: "text" };
import modelApprovalTemplate from "../prompts/tools/task-model-approval.md" with { type: "text" };
import { EPHEMERAL_MODEL_CHANGE_ROLE, PREWALK_MODEL_CHANGE_ROLE } from "../session/session-entries";
import type { ToolSession } from "../tools";
import { getBundledAgent } from "./agents";
import { cfgTaskDisabledAgents } from "./settings";
import type { AgentDefinition } from "./types";

const MODEL_ROLES = ["smol", "default", "slow"] as const;
export type DelegationRole = (typeof MODEL_ROLES)[number];
type UpgradeDecision = "allowed" | "denied" | "ask";
const UPGRADE_ENTRY_TYPE = "task_model_upgrade";

function isDelegationRole(role: string | undefined): role is DelegationRole {
	return role === "smol" || role === "default" || role === "slow";
}

function configuredDelegationRole(session: ToolSession, role: string | undefined): DelegationRole | undefined {
	const settings = session.settings.grantAuthority();
	let current = role;
	const visited = new Set<string>();
	while (current && !visited.has(current)) {
		if (isDelegationRole(current)) return current;
		visited.add(current);
		current = resolveExplicitModelRole(settings.getModelRole(current), settings);
	}
	return undefined;
}

function resolveModel(session: ToolSession, patterns: string[]): Model | undefined {
	return session.modelRegistry
		? resolveModelOverride(patterns, session.modelRegistry, session.settings.grantAuthority()).model
		: undefined;
}

function roleMatches(session: ToolSession, role: DelegationRole, patterns: string[], model?: Model): boolean {
	const rolePatterns = resolveConfiguredModelPatterns(`@${role}`, session.settings.grantAuthority());
	return model
		? routedModelsAreEqual(model, resolveModel(session, rolePatterns))
		: patterns.some(pattern => rolePatterns.includes(pattern));
}

/** The active model's configured tier, using recorded role identity to disambiguate shared models. */
function currentDelegationRole(session: ToolSession): DelegationRole | undefined {
	const inherited = session.getDelegationRole?.();
	if (inherited) return inherited;
	const active = session.getActiveModelString?.();
	let patterns = active ? [active] : [];
	let model = session.getActiveModel?.() ?? resolveModel(session, patterns);
	let transient = false;
	const branch = session.sessionManager?.getBranch() ?? [];
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (
			entry.type === "model_change" &&
			(entry.role === EPHEMERAL_MODEL_CHANGE_ROLE || entry.role === PREWALK_MODEL_CHANGE_ROLE)
		) {
			if (entry.model === active) transient = true;
			continue;
		}
		if (transient && entry.type === "model_change") {
			// A retry/prewalk route must not by itself give Main a higher identity.
			patterns = [entry.model];
			model = resolveModel(session, patterns);
		}
		const role =
			entry.type === "session_init"
				? (entry.delegationRole ?? entry.modelRole)
				: entry.type === "model_change"
					? entry.role
					: undefined;
		const tier = configuredDelegationRole(session, role);
		if (tier && roleMatches(session, tier, patterns, model)) return tier;
		if (transient && entry.type === "model_change") break;
	}
	if (transient && patterns[0] === active) return undefined;
	return (["default", "slow", "smol"] as const).find(role => roleMatches(session, role, patterns, model));
}

/** Only named roles and inherited assignments carry a delegation tier. */
export function selectedDelegationRole(
	session: ToolSession,
	role: string | undefined,
	inheritsSessionModel = false,
): DelegationRole | undefined {
	if (inheritsSessionModel) return currentDelegationRole(session);
	return configuredDelegationRole(session, role);
}

export function delegationAgents(session: ToolSession): AgentDefinition[] {
	const settings = session.settings;
	const disabled = new Set([
		...cfgTaskDisabledAgents.get(settings),
		...cfgTaskDisabledAgents.get(settings.grantAuthority()),
	]);
	if (disabled.has("task")) return [];
	const current = currentDelegationRole(session);
	const roles: readonly DelegationRole[] =
		current === "smol"
			? ["default", "slow"]
			: current === "default"
				? ["slow"]
				: current === "slow"
					? ["default"]
					: [];
	if (roles.length === 0) return [];
	const task = getBundledAgent("task");
	if (!task) throw new Error("Bundled task agent is unavailable");
	return roles
		.filter(role => !disabled.has(role) && !childRoleDelegationDenial(session, role))
		.map(role => ({
			...task,
			name: role,
			description: prompt.render(modelRoleDescription, { role }),
			model: [`@${role}`],
			filePath: undefined,
		}));
}

function upgradeDecision(session: ToolSession): UpgradeDecision {
	const sessionId = session.sessionManager?.getSessionId?.();
	if (!sessionId) return "ask";
	const entries = session.sessionManager?.getEntries() ?? [];
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type !== "custom" || entry.customType !== UPGRADE_ENTRY_TYPE || !isRecord(entry.data)) continue;
		if (entry.data.sessionId !== sessionId) continue;
		if (entry.data.decision === "allowed" || entry.data.decision === "denied") return entry.data.decision;
	}
	return "ask";
}

/** Provider-facing facts; the journal remains the authority for approval. */
export interface DelegationContext {
	role: DelegationRole | undefined;
	subagent: boolean;
	approval: UpgradeDecision;
}

export function delegationContext(session: ToolSession): DelegationContext {
	const role = currentDelegationRole(session);
	return {
		role,
		subagent: (session.taskDepth ?? 0) > 0,
		approval: role === "slow" ? "allowed" : upgradeDecision(session),
	};
}

interface AgentDelegation {
	agent: string;
	assignment: string;
}

interface PendingUpgrade {
	sessionId: string;
	controller: AbortController;
	promise: Promise<void>;
	waiters: number;
}

const pendingUpgrades = new WeakMap<ToolSession, PendingUpgrade>();

async function approveUpgrade(
	session: ToolSession,
	delegation: AgentDelegation,
	current: DelegationRole,
	target: DelegationRole,
	signal?: AbortSignal,
): Promise<void> {
	signal?.throwIfAborted();
	const manager = session.sessionManager;
	const sessionId = manager?.getSessionId?.();
	if (!manager?.appendEntriesAtomically || !sessionId)
		throw new Error("Higher-tier delegation requires an owning atomic session journal.");
	const appendEntries = manager.appendEntriesAtomically.bind(manager);
	let pending = pendingUpgrades.get(session);
	if (pending?.sessionId !== sessionId) pending = undefined;
	if (!pending) {
		const controller = new AbortController();
		const removeDispose = session.registerDisposeCallback?.(() => controller.abort());
		const removeChange = session.registerSessionChangeCallback?.(() => controller.abort());
		const promise = (async () => {
			if (session.isSleepModeActive?.()) {
				throw new Error("Higher-tier delegation requires user approval, which is unavailable in sleep mode.");
			}
			const context = session.getToolContext?.();
			const ui = context?.ui;
			if (session.canPromptUser === false || !(context?.hasUI ?? session.canPromptUser ?? session.hasUI) || !ui) {
				throw new Error("Higher-tier delegation needs user approval; no interactive approval UI is available.");
			}
			const [title, ...body] = prompt
				.render(modelApprovalTemplate, {
					current,
					target,
					assignment: replaceTabs(
						sanitizeText(session.obfuscate?.(delegation.assignment) ?? delegation.assignment),
					),
				})
				.split("\n");
			const explanation = body.join("\n").trim();
			const answer = await untilAborted(controller.signal, () =>
				ui.approveModelUpgrade
					? ui.approveModelUpgrade(title!, explanation, controller.signal)
					: ui.select(`${title}\n\n${explanation}`, ["Approve", "Deny"], {
							signal: controller.signal,
							initialIndex: 1,
						}),
			);
			controller.signal.throwIfAborted();
			if (answer !== "Approve" && answer !== "Deny") {
				throw new Error("Agent delegation approval was dismissed; no session decision was recorded.");
			}
			await appendEntries(() => {
				controller.signal.throwIfAborted();
				if (manager.getSessionId?.() !== sessionId) {
					throw new Error("Session changed while awaiting agent delegation approval.");
				}
				manager.appendCustomEntry(UPGRADE_ENTRY_TYPE, {
					sessionId,
					decision: answer === "Approve" ? "allowed" : "denied",
				});
			});
		})();
		pending = { sessionId, controller, promise, waiters: 0 };
		pendingUpgrades.set(session, pending);
		const release = () => {
			if (pendingUpgrades.get(session)?.promise === promise) pendingUpgrades.delete(session);
			removeDispose?.();
			removeChange?.();
		};
		void promise.then(release, release);
	}
	pending.waiters++;
	try {
		await untilAborted(signal, pending.promise);
		signal?.throwIfAborted();
	} finally {
		pending.waiters--;
		if (pending.waiters === 0) {
			if (pendingUpgrades.get(session) === pending) pendingUpgrades.delete(session);
			pending.controller.abort();
		}
	}
}

/** The normal spawn depth gate still applies, even when a lower-tier agent would be permitted here. */
export function childRoleDelegationDenial(session: ToolSession, agent: string): string | undefined {
	if ((session.taskDepth ?? 0) === 0) return undefined;
	const current = currentDelegationRole(session);
	if (
		current &&
		(agent === "default" || agent === "slow") &&
		MODEL_ROLES.indexOf(agent) > MODEL_ROLES.indexOf(current)
	) {
		return `Subagents cannot invoke higher-tier agent "${agent}" from ${current}. Report the blocker and evidence to Main instead.`;
	}
}

/** Authorize default/slow identities, independently of their model configuration or routing. */
export async function authorizeAgentDelegation(
	session: ToolSession,
	delegation: AgentDelegation,
	signal?: AbortSignal,
): Promise<void> {
	signal?.throwIfAborted();
	const childDenial = childRoleDelegationDenial(session, delegation.agent);
	if (childDenial) throw new Error(childDenial);
	const current = currentDelegationRole(session);
	const target = delegation.agent === "default" || delegation.agent === "slow" ? delegation.agent : undefined;
	if (!current || !target || MODEL_ROLES.indexOf(target) <= MODEL_ROLES.indexOf(current)) return;
	const sessionId = session.sessionManager?.getSessionId?.();
	if (
		(sessionId !== undefined && pendingUpgrades.get(session)?.sessionId === sessionId) ||
		upgradeDecision(session) === "ask"
	) {
		await approveUpgrade(session, delegation, current, target, signal);
	}
	if (session.sessionManager?.getSessionId?.() !== sessionId) {
		throw new Error("Session changed while awaiting agent delegation approval.");
	}
	if (upgradeDecision(session) !== "allowed") {
		throw new Error(
			"Higher-tier delegation was denied for this main session. Continue within the current tier or report the blocker; do not request approval again.",
		);
	}
}
