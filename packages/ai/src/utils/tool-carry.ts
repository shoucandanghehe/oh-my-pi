import { isCatalogEndpointUrl } from "@oh-my-pi/pi-catalog/compat/catalog-endpoint";
import type { Model } from "../types";

/**
 * Whether transcript records can carry Responses `additional_tools` on the provider's
 * own endpoint. A proxy could silently drop these items. Session-scoped tool changes
 * (including Codex) have a separate `supports-mid-conversation-tool-changes` policy.
 */
export function sendsAdditionalTools(model: Model): boolean {
	const compat = model.compat as { supportsAdditionalTools?: boolean } | undefined;
	return (
		model.api === "openai-responses" &&
		compat?.supportsAdditionalTools === true &&
		// No `baseUrl` sends to the provider's own default endpoint.
		(!model.baseUrl || isCatalogEndpointUrl(model, model.baseUrl))
	);
}

/**
 * Whether `model`'s provider keeps its declared tools byte-stable and carries tool changes after
 * the cached prefix: Anthropic mid-conversation tool controls, or OpenAI Responses
 * `additional_tools` items.
 */
export function carriesToolChanges(model: Model): boolean {
	const compat = model.compat as { supportsMidConversationToolChanges?: boolean } | undefined;
	return compat?.supportsMidConversationToolChanges === true || sendsAdditionalTools(model);
}
