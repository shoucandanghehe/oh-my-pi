import type { Model } from "../types";
import { isCatalogEndpointUrl } from "./catalog-endpoint";
import { resolveCatalogPolicy } from "./catalog-policy";

/** Only first-party endpoints inherit the catalog's local expiry policy. Explicit settings win on any host. */
export function isPromptCachePersistent(model: Model): boolean {
	if (model.promptCachePersistent !== undefined) return model.promptCachePersistent;
	return resolveCatalogPolicy(model).promptCachePersistent === true && isCatalogEndpointUrl(model, model.baseUrl);
}
