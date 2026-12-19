import { isDeepStrictEqual } from "node:util";

// Snapshot the provider's encoded route, not the catalog id: aliases and effort tiers
// can legitimately have different wire names. Hooks may mutate nested routing in place.
const routeFields = ["model", "modelId", "models", "fallbacks", "route", "provider", "providerOptions"];

function routeOf(payload: unknown): unknown[] {
	return routeFields.map(key => (payload && typeof payload === "object" ? Reflect.get(payload, key) : undefined));
}

export function guardLockedRoute(payload: unknown): (result: unknown) => void {
	const route = structuredClone(routeOf(payload));
	return result => {
		if (!isDeepStrictEqual(route, routeOf(result))) {
			throw new Error("Session model locked. Request overrides cannot change the model or upstream route.");
		}
	};
}
