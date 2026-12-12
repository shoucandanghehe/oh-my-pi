import type { Model } from "../types";
import { isCatalogEndpointUrl } from "./catalog-endpoint";
import { resolveCatalogPolicy } from "./catalog-policy";

/** An explicit endpoint setting wins; the catalog's persistence guarantee covers first-party hosts only. */
export function isPromptCachePersistent(model: Model): boolean {
	if (model.promptCachePersistent !== undefined) return model.promptCachePersistent;
	return resolveCatalogPolicy(model).promptCachePersistent === true && isCatalogEndpointUrl(model, model.baseUrl);
}
