import type { ImageContent } from "@oh-my-pi/pi-ai";
import { OMP_RICHTEXT_MIME } from "../atoms/clipboard";

const OSC5522_PREFIX = "\x1b]5522;";
const OSC_TERMINATOR_ST = "\x1b\\";
const OSC_TERMINATOR_BEL = "\x07";
const PASTE_EVENT_NAME_BASE64 = Buffer.from("Paste event", "utf8").toString("base64");

const IMAGE_MIME_PRIORITY = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
const TEXT_MIME_TYPE = "text/plain";
const HTML_MIME_TYPE = "text/html";
/** Kitty's "give me the list of available MIME types" sentinel — see `TARGETS_MIME` in `kitty/clipboard.py`. */
const MIME_LISTING_TARGET = ".";

type PasteReadKind = "image" | "text" | "html" | "richText";

export interface Osc5522Packet {
	metadata: Map<string, string>;
	payload: string;
}

/** Destination captured from the focus that received the unsolicited notification. */
export interface EnhancedPasteDelivery {
	readonly acceptsHtml: boolean;
	/** Present only when older input must finish before this paste can land. */
	readonly ready: Promise<void> | undefined;
	isCurrent(): boolean;
	pasteText(text: string): void | Promise<void>;
	/** The MIME type is available before the image bytes, so the draft can show its chip early. */
	pasteImage(image: Promise<ImageContent | null>, mimeType: string): void | Promise<void>;
	pasteHtml(html: string): void | Promise<void>;
	/** Structured clipboard fallback for destinations that accept atoms. */
	pasteRichText?(json: string): void | Promise<void>;
	/** Capture now, await ready before placing. False when the terminal clipboard is unavailable. */
	pasteNative(): boolean | Promise<boolean>;
	finish(): void;
}

interface PasteListing {
	ready?: boolean;
	readonly mimes: string[];
	readonly delivery: EnhancedPasteDelivery;
	kittyDotPayload?: true;
	readonly pw?: string;
	readonly loc?: "primary";
}

interface PasteRead {
	readonly listing: PasteListing;
	readonly id: string;
	readonly kind: PasteReadKind;
	readonly mimeType: string;
	readonly chunks: string[];
	readonly image: PromiseWithResolvers<ImageContent | null> | undefined;
}

export interface EnhancedPasteHandlers {
	write(data: string): void;
	beginPaste(): EnhancedPasteDelivery | undefined;
	showStatus(message: string): void;
}

export function isOsc5522Packet(data: string): boolean {
	return data.startsWith(OSC5522_PREFIX) && (data.endsWith(OSC_TERMINATOR_ST) || data.endsWith(OSC_TERMINATOR_BEL));
}

function decodeBase64Utf8(value: string): string | undefined {
	try {
		return Buffer.from(value, "base64").toString("utf8");
	} catch {
		return undefined;
	}
}

function parseMetadata(raw: string): Map<string, string> {
	const metadata = new Map<string, string>();
	for (const part of raw.split(":")) {
		const eq = part.indexOf("=");
		if (eq <= 0) continue;
		metadata.set(part.slice(0, eq), part.slice(eq + 1));
	}
	return metadata;
}

export function parseOsc5522Packet(data: string): Osc5522Packet | undefined {
	if (!isOsc5522Packet(data)) return undefined;
	const bodyEnd = data.endsWith(OSC_TERMINATOR_BEL) ? data.length - 1 : data.length - OSC_TERMINATOR_ST.length;
	const body = data.slice(OSC5522_PREFIX.length, bodyEnd);
	const separator = body.indexOf(";");
	const metadataRaw = separator === -1 ? body : body.slice(0, separator);
	const payload = separator === -1 ? "" : body.slice(separator + 1);
	return { metadata: parseMetadata(metadataRaw), payload };
}

/** Preserve a structured document before considering any standalone bitmap it also offers. */
function choosePasteMime(
	mimes: readonly string[],
	html: boolean,
	richText: boolean,
): { kind: PasteReadKind; mimeType: string } | undefined {
	if (richText && mimes.includes(OMP_RICHTEXT_MIME)) {
		return html && mimes.includes(HTML_MIME_TYPE)
			? { kind: "html", mimeType: HTML_MIME_TYPE }
			: { kind: "richText", mimeType: OMP_RICHTEXT_MIME };
	}
	for (const mimeType of IMAGE_MIME_PRIORITY) {
		if (mimes.includes(mimeType)) return { kind: "image", mimeType };
	}
	if (html && mimes.includes(HTML_MIME_TYPE)) return { kind: "html", mimeType: HTML_MIME_TYPE };
	return mimes.includes(TEXT_MIME_TYPE) ? { kind: "text", mimeType: TEXT_MIME_TYPE } : undefined;
}

export class EnhancedPasteController {
	#listing: PasteListing | undefined;
	readonly #pending: (PasteListing & { selected: { kind: PasteReadKind; mimeType: string } })[] = [];
	readonly #applying = new Set<PasteListing>();
	#active: PasteListing | undefined;
	#read: PasteRead | undefined;
	#nextReadId = 0;
	readonly #handlers: EnhancedPasteHandlers;

	constructor(handlers: EnhancedPasteHandlers) {
		this.#handlers = handlers;
	}

	enable(): void {
		this.#handlers.write("\x1b[?5522h");
	}

	/** Switching ANSI panes stops new notifications but leaves the host's reads in flight. */
	disable(options?: { keepPending?: boolean }): void {
		this.#handlers.write("\x1b[?5522l");
		if (options?.keepPending) return;
		this.cancel();
		// Explicit replies carry their request id, so a late reply cannot land after re-enabling.
		this.#read = undefined;
	}

	/** Release ordered input immediately; drain an outstanding wire reply before requesting more. */
	cancel(): void {
		const active = this.#active;
		const listing = this.#listing;
		const pending: PasteListing[] = this.#pending.splice(0);
		pending.push(...this.#applying);
		this.#applying.clear();
		this.#active = this.#listing = undefined;
		if (this.#read) {
			this.#read.chunks.length = 0;
			this.#read.image?.resolve(null);
		}
		active?.delivery.finish();
		listing?.delivery.finish();
		for (const item of pending) item.delivery.finish();
	}

	handleInput(data: string): boolean {
		const packet = parseOsc5522Packet(data);
		if (!packet) return false;
		this.#handlePacket(packet);
		return true;
	}

	#handlePacket(packet: Osc5522Packet): void {
		if (packet.metadata.get("type") !== "read") return;
		const status = packet.metadata.get("status");
		const id = packet.metadata.get("id");
		if (id !== undefined) {
			const read = this.#read;
			if (!read || read.id !== id) return;
			if (status === "DATA") {
				const mime = packet.metadata.get("mime");
				if (this.#active === read.listing && mime && decodeBase64Utf8(mime) === read.mimeType && packet.payload)
					read.chunks.push(packet.payload);
			} else if (status && status !== "OK") {
				this.#read = undefined;
				if (this.#active !== read.listing) this.#startNext();
				else if (status === "DONE") this.#applyRead(read);
				else {
					read.image?.resolve(null);
					this.#handlers.showStatus(`Enhanced paste failed: ${status}`);
					this.#finish(read.listing);
				}
			}
			return;
		}

		// Notifications are unsolicited and have no id. Replies echo the id sent by the app.
		if (status === "OK") {
			this.#listing?.delivery.finish();
			const delivery = this.#handlers.beginPaste();
			this.#listing = delivery && {
				delivery,
				mimes: [],
				pw: packet.metadata.get("pw"),
				loc: packet.metadata.get("loc") === "primary" ? "primary" : undefined,
			};
			return;
		}
		const listing = this.#listing;
		if (!listing) return;
		if (status === "DATA") this.#appendMime(listing, packet);
		else if (status) {
			this.#listing = undefined;
			if (status === "DONE") {
				const { delivery } = listing;
				const selected = choosePasteMime(listing.mimes, delivery.acceptsHtml, delivery.pasteRichText !== undefined);
				if (!selected) {
					this.#applying.add(listing);
					void this.#apply(listing, async () => {
						if (listing.loc === "primary" || !(await delivery.pasteNative())) {
							if (delivery.isCurrent())
								this.#handlers.showStatus("Clipboard paste has no supported text or image data");
						}
					});
					return;
				}
				const pending = { ...listing, selected };
				this.#pending.push(pending);
				if (delivery.ready) void delivery.ready.then(() => this.#startNext(pending));
				else this.#startNext(pending);
			} else {
				this.#handlers.showStatus(`Enhanced paste failed: ${status}`);
				listing.delivery.finish();
			}
		}
	}

	#appendMime(listing: PasteListing, packet: Osc5522Packet): void {
		const encodedMime = packet.metadata.get("mime");
		if (!encodedMime) return;
		const mimeType = decodeBase64Utf8(encodedMime);
		if (!mimeType) return;
		// Kitty packs available MIME types into a "." payload; other terminals send one DATA packet per type.
		if (mimeType === MIME_LISTING_TARGET) {
			const mimes = decodeBase64Utf8(packet.payload);
			if (!mimes) return;
			listing.kittyDotPayload = true;
			for (const candidate of mimes.split(/\s+/)) {
				if (candidate && candidate !== MIME_LISTING_TARGET) listing.mimes.push(candidate);
			}
		} else listing.mimes.push(mimeType);
	}

	#startNext(ready?: PasteListing): void {
		if (ready) ready.ready = true;
		if (this.#active || this.#read) return;
		const index = this.#pending.findIndex(item => item.ready);
		if (index < 0) return;
		const listing = this.#pending.splice(index, 1)[0]!;
		this.#active = listing;
		const { delivery } = listing;
		if (!delivery.isCurrent()) {
			this.#finish(listing);
			return;
		}
		const { selected } = listing;
		const id = `paste-${++this.#nextReadId}`;
		const image = selected.kind === "image" ? Promise.withResolvers<ImageContent | null>() : undefined;
		this.#read = { listing, id, ...selected, chunks: [], image };
		if (image) {
			void this.#apply(listing, async () => {
				await Promise.all([image.promise, listing.delivery.pasteImage(image.promise, selected.mimeType)]);
			});
		}
		const mime = Buffer.from(selected.mimeType, "utf8").toString("base64");
		const metadata = ["type=read", `id=${id}`];
		if (listing.loc) metadata.push(`loc=${listing.loc}`);
		if (listing.pw) metadata.push(`pw=${listing.pw}`, `name=${PASTE_EVENT_NAME_BASE64}`);
		if (listing.kittyDotPayload)
			this.#handlers.write(`${OSC5522_PREFIX}${metadata.join(":")};${mime}${OSC_TERMINATOR_BEL}`);
		else this.#handlers.write(`${OSC5522_PREFIX}${metadata.join(":")}:mime=${mime}${OSC_TERMINATOR_BEL}`);
	}

	#applyRead(read: PasteRead): void {
		const { listing, image, kind, mimeType } = read;
		const { delivery } = listing;
		const bytes = Buffer.concat(read.chunks.map(chunk => Buffer.from(chunk, "base64")));
		if (!delivery.isCurrent() || bytes.byteLength === 0) {
			if (delivery.isCurrent()) this.#handlers.showStatus("Clipboard paste was empty");
			if (image) image.resolve(null);
			else this.#finish(listing);
			return;
		}
		if (image) {
			image.resolve({ type: "image", data: bytes.toString("base64"), mimeType });
			return;
		}
		// A paste can open a dialog that needs its own clipboard read before the draft can finish.
		this.#active = undefined;
		this.#applying.add(listing);
		const text = bytes.toString("utf8");
		void this.#apply(listing, () => {
			if (kind === "richText") return delivery.pasteRichText?.(text);
			if (kind === "html") return delivery.pasteHtml(text);
			return delivery.pasteText(text);
		});
		this.#startNext();
	}

	async #apply(listing: PasteListing, run: () => void | Promise<void>): Promise<void> {
		try {
			if (listing.delivery.isCurrent()) {
				const work = run();
				if (work) await work;
			}
		} catch (error) {
			if (listing.delivery.isCurrent()) this.#handlers.showStatus(`Paste failed: ${String(error)}`);
		} finally {
			this.#finish(listing);
		}
	}

	#finish(listing: PasteListing): void {
		if (this.#active === listing) this.#active = undefined;
		else if (!this.#applying.delete(listing)) return;
		listing.delivery.finish();
		this.#startNext();
	}
}
