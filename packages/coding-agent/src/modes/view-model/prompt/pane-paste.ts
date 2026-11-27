import type { ImageContent } from "@oh-my-pi/pi-ai";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { loadImageInput } from "../../../utils/image-loading";
import { isVideoPath } from "../../../utils/video-preview";
import { extractImagePathFromText } from "./custom-editor";

/** A paste and the input following it share one FIFO on the originating draft. */
export class PanePaste {
	#active: (() => void) | undefined;
	readonly #held: (() => void)[] = [];
	readonly #pending = new Set<() => void>();

	get pending(): boolean {
		return this.#pending.size > 0;
	}

	hold(replay: () => void): boolean {
		if (!this.#active) return false;
		this.#held.push(replay);
		return true;
	}

	begin() {
		const ready = this.#active ? Promise.withResolvers<void>() : undefined;
		const release = () => {
			if (this.#active !== finish) return;
			this.#active = undefined;
			while (!this.#active && this.#held.length) this.#held.shift()!();
		};
		const finish = () => {
			if (!this.#pending.delete(finish)) return;
			ready?.resolve();
			release();
		};
		this.#pending.add(finish);
		if (ready) {
			this.#held.push(() => {
				if (!this.#pending.has(finish)) return;
				this.#active = finish;
				ready.resolve();
			});
		} else this.#active = finish;
		return { ready: ready?.promise, isPending: () => this.#pending.has(finish), finish, release };
	}

	reset(): void {
		this.#held.length = 0;
		for (const finish of this.#pending) finish();
	}
}

interface PanePathPasteTarget {
	isCurrent(): boolean;
	attach(image: ImageContent, sourcePath?: string): void | Promise<void>;
	pasteText(text: string): void;
	showError(error: unknown): void;
}

/** Typed paths survive failed attachments as text. Finder URLs yield to the other clipboard formats. */
export async function pastePaneImagePaths(
	paths: readonly string[],
	cwd: string,
	target: PanePathPasteTarget,
	source: "text" | "finder" = "text",
): Promise<boolean> {
	let attached = false;
	for (const item of paths) {
		if (!target.isCurrent()) break;
		const path = source === "finder" ? extractImagePathFromText(item) : item;
		if (!path) continue;
		try {
			const image = isVideoPath(path) ? null : await loadImageInput({ path, cwd, autoResize: false });
			if (!target.isCurrent()) break;
			if (image) {
				await target.attach({ type: "image", data: image.data, mimeType: image.mimeType }, image.resolvedPath);
				attached = true;
				continue;
			}
		} catch (error) {
			if (!target.isCurrent()) break;
			if (!isEnoent(error)) target.showError(error);
		}
		if (source === "text") target.pasteText(path);
	}
	return attached;
}
