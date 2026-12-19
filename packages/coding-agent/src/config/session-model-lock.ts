import type { ApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import type { SessionManager } from "../session/session-manager";
import { scopeModelRegistry } from "./account-pools";
import type { ApiKeyResolverModel, ApiKeyResolverOptions } from "./api-key-resolver";
import type { ModelRegistry } from "./model-registry";
import { formatModelStringWithRouting, resolveSessionModelSelector } from "./model-resolver";

export function assertSessionModel(registry: ModelRegistry, model: Model): boolean {
	const selector = registry.sessionModelLock?.();
	if (selector === undefined) return false;
	if (formatModelStringWithRouting(model) !== selector) {
		throw new Error(`Session model locked to ${selector}. Use /model unlock before switching models.`);
	}
	return true;
}

/** Direct HTTP clients bypass streamSimple and can retry after their original credential check. */
export function sessionModelFetch(registry: ModelRegistry, model: Model, send: FetchImpl): FetchImpl {
	return async (input, init) => {
		assertSessionModel(registry, model);
		return send(input, init);
	};
}

/** A missing locked model is an error, never an invitation to try a role or the provider's default. */
export function lockedSessionModel(registry: ModelRegistry): Model | undefined {
	const selector = registry.sessionModelLock?.();
	if (selector === undefined) return undefined;
	const resolved = resolveSessionModelSelector(registry, selector);
	if (!resolved || formatModelStringWithRouting(resolved.model) !== selector) {
		throw new Error(`Locked session model ${selector} is unavailable. Restore its provider or credentials.`);
	}
	return resolved.model;
}

/** Keep already running children on the outgoing conversation when Main opens a different one. */
export function sessionModelRegistry(target: ModelRegistry, manager: SessionManager): ModelRegistry {
	let child: ModelRegistry | undefined;
	let owner: string | undefined;
	return withSessionModelLock(
		target,
		() => manager.getHeader()?.modelLock,
		() => {
			let header = manager.getHeader();
			if (!child || owner !== header?.id) {
				owner = header?.id;
				child = withSessionModelLock(target, () => {
					const current = manager.getHeader();
					if (current?.id === header?.id) header = current;
					return header?.modelLock;
				});
			}
			return child;
		},
	);
}

/**
 * The session owns this view, never the shared catalog. Leave historical lookups (find/getAll) intact;
 * constrain candidate pools and check the actual request again, including resolvers held across a lock change.
 */
export function withSessionModelLock(
	target: ModelRegistry,
	readLock: () => string | undefined,
	forSessionAgent?: () => ModelRegistry,
): ModelRegistry {
	const view = scopeModelRegistry(target, {
		sessionModelLock: readLock,
		modelLockSource: target,
		forSessionAgent,
		getAvailable(kind = "chat") {
			const selector = readLock();
			if (selector === undefined) return target.getAvailable(kind);
			const model = resolveSessionModelSelector(target, selector)?.model;
			return model && (kind === "all" || modelKind(model) === kind) ? [model] : [];
		},
		getAvailableForProviders(providers, kind) {
			if (readLock() === undefined) return target.getAvailableForProviders(providers, kind);
			return view.getAvailable(kind).filter(model => providers.has(model.provider));
		},
		async getApiKey(model, sessionId, options) {
			assertSessionModel(view, model);
			return target.getApiKey(model, sessionId, options);
		},
		async getApiKeyAndHeaders(model) {
			assertSessionModel(view, model);
			return target.getApiKeyAndHeaders(model);
		},
		resolver(candidate: string | ApiKeyResolverModel, options?: ApiKeyResolverOptions | string): ApiKeyResolver {
			const resolve =
				typeof candidate === "string"
					? target.resolver(candidate, typeof options === "string" ? { sessionId: options } : options)
					: target.resolver(candidate, typeof options === "string" ? options : options?.sessionId);
			const provider = typeof candidate === "string" ? candidate : candidate.provider;
			const keyOptions = typeof options === "object" ? options : undefined;
			const id = typeof candidate === "string" ? keyOptions?.modelId : candidate.id;
			const scoped: ApiKeyResolver = context => {
				const lock = lockedSessionModel(view);
				if (lock && (provider !== lock.provider || (id !== undefined && id !== lock.id))) {
					throw new Error(
						`Session model locked to ${formatModelStringWithRouting(lock)}. Use /model unlock first.`,
					);
				}
				return resolve(context);
			};
			scoped.modelLocked = model => {
				if (!assertSessionModel(view, model)) return false;
				const canonical = lockedSessionModel(view)!;
				const wireId = model.requestModelId ?? model.id;
				if (
					wireId !== (canonical.requestModelId ?? canonical.id) &&
					!Object.values(canonical.thinking?.effortRouting ?? {}).includes(wireId)
				) {
					throw new Error(
						`Session model locked to ${formatModelStringWithRouting(canonical)}. Invalid request model ${wireId}.`,
					);
				}
				return true;
			};
			return scoped;
		},
	});
	return view;
}
