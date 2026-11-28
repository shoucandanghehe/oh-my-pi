import type { ImageContent } from "@oh-my-pi/pi-ai";
import { restoreDetachedDraft } from "../../../slash-commands/helpers/draft";
import type { Composer } from "../../../ui/composer/composer";
import { shiftImageMarkers } from "./composer-attachments";

export interface AgentWorkspaceDraft {
	text: string;
	images?: ImageContent[];
	links?: (string | undefined)[];
}

/** A draft outlives its renderer; asynchronous failures still go back to this agent's draft. */
export class AgentPaneDraft {
	#saved: AgentWorkspaceDraft & { cursor?: number } = { text: "" };
	#composer: Composer | undefined;

	attach(composer: Composer): void {
		this.#composer = composer;
		const { text, images, links, cursor } = this.#saved;
		composer.setDraft(text, images);
		if (links) composer.pendingImageLinks.splice(0, links.length, ...links);
		composer.relinkImages();
		if (cursor !== undefined) composer.setCursor(cursor);
	}

	detach(composer: Composer): void {
		if (this.#composer !== composer) return;
		this.#saved = {
			text: composer.expandedText(),
			images: [...composer.pendingImages],
			links: [...composer.pendingImageLinks],
			cursor: composer.cursor(),
		};
		this.#composer = undefined;
	}

	restore(draft: AgentWorkspaceDraft): void {
		if (this.#composer) {
			restoreDetachedDraft(this.#composer, draft.text, draft.images, draft.links);
			return;
		}
		const old = this.#saved;
		const prefix = shiftImageMarkers(draft.text, old.images?.length ?? 0);
		this.#saved = {
			text: [prefix, old.text].filter(text => text.trim()).join("\n\n"),
			images: [...(old.images ?? []), ...(draft.images ?? [])],
			links: [...(old.links ?? []), ...(draft.links ?? draft.images?.map(() => undefined) ?? [])],
		};
	}
}
