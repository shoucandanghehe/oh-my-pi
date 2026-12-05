import { type Accessor, type Signal, signal, untrack } from "@oh-my-pi/pi-tui";
import type { BtwHistoryRecord } from "../../session/btw-history";
import type { SessionEntry } from "../../session/session-entries";
import { BtwNote } from "../../ui/overlays/panels/btw-note";
import type { TranscriptBlock } from "../../ui/shell";
import type { InteractiveModeContext } from "../types";
import type { BtwNoteAction, BtwNoteHost } from "../view-model/overlays/btw-note";

export type BtwNoteCommand = Exclude<BtwNoteAction, "btw-focus" | "btw-blur" | "btw-expand" | "btw-reply" | "btw-fold">;

interface NoteCommands extends Omit<BtwNoteHost, "run"> {
	run(record: BtwHistoryRecord, action: BtwNoteCommand): void;
}

/** A topic's signals outlive its block, which a transcript rebuild may drop. */
interface Note {
	readonly record: Signal<BtwHistoryRecord>;
	readonly folded: Signal<boolean>;
	readonly revision: Signal<number>;
	block?: TranscriptBlock;
}

export class BtwTranscriptNotes {
	#notes = new Map<string, Note>();
	readonly #focus = signal<string | undefined>(undefined);
	readonly #host: BtwNoteHost;
	readonly focusedId: Accessor<string | undefined> & Pick<Signal<string | undefined>, "peek"> = this.#focus;

	constructor(
		private readonly view: Pick<
			InteractiveModeContext,
			"present" | "shell" | "transcriptBlocks" | "assistantImagesVisible"
		>,
		commands: NoteCommands,
		private readonly focusComposer = true,
	) {
		this.#host = {
			...commands,
			run: (record, action) => {
				switch (action) {
					case "btw-focus":
						if (!this.focusComposer) break;
						this.#focus.set(this.#focus.peek() === record.id ? undefined : record.id);
						break;
					case "btw-blur":
						if (this.#focus.peek() === record.id) this.clearFocus();
						break;
					case "btw-reply":
					case "btw-expand":
						this.#notes.get(record.id)?.folded.set(false);
						if (this.focusComposer) this.#focus.set(record.id);
						break;
					case "btw-fold":
						this.#notes.get(record.id)?.folded.set(true);
						if (this.#focus.peek() === record.id) this.clearFocus();
						break;
					default:
						commands.run(record, action);
				}
			},
		};
	}

	clearFocus(): void {
		this.#focus.set(undefined);
	}

	clear(): void {
		this.clearFocus();
		for (const note of this.#notes.values()) if (note.block) this.view.shell.transcript.remove(note.block);
		this.#notes.clear();
	}

	has(id: string): boolean {
		return this.#notes.has(id);
	}

	isFolded(id: string): boolean | undefined {
		return this.#notes.get(id)?.folded.peek();
	}

	update(record: BtwHistoryRecord): void {
		this.#notes.get(record.id)?.record.set(record);
	}

	/** Refresh mounted notes, dropping a card when its thread is deleted. */
	sync(readRecord: (id: string) => BtwHistoryRecord | undefined): void {
		for (const [id, note] of this.#notes) {
			const record = readRecord(id);
			if (record) note.record.set(record);
			else {
				if (note.block) this.view.shell.transcript.remove(note.block);
				this.#notes.delete(id);
			}
		}
	}

	/** Redraw when the commands or inject status change without a new record. */
	refresh(id: string): void {
		const note = this.#notes.get(id);
		if (note) note.revision.set(note.revision.peek() + 1);
	}

	/** Reopens a shown note or appends a note for a new topic. */
	show(record: BtwHistoryRecord, append: boolean): void {
		const existing = this.#notes.get(record.id);
		if (existing) {
			existing.record.set(record);
			existing.folded.set(false);
		} else if (append) {
			this.#mount(this.#create(record, false));
		}
	}

	place(records: readonly BtwHistoryRecord[], branch: readonly SessionEntry[]): void {
		const shown = new Set(untrack(this.view.shell.transcript.blocks));
		const onBranch = new Set<string>();
		const anchors: { at: number; block: TranscriptBlock }[] = [];
		for (const entry of branch) {
			onBranch.add(entry.id);
			if (entry.type !== "message") continue;
			const block = this.view.transcriptBlocks.get(entry.message);
			if (block && shown.has(block)) anchors.push({ at: entry.message.timestamp, block });
		}
		const notes = new Map<string, Note>();
		const inserts: { before: TranscriptBlock | undefined; at: number; note: Note }[] = [];
		for (const record of records) {
			if (record.leafId !== null && !onBranch.has(record.leafId)) continue;
			const existing = this.#notes.get(record.id);
			const note = existing ?? this.#create(record, true);
			if (existing) note.record.set(record);
			notes.set(record.id, note);
			if (note.block && shown.has(note.block)) continue;
			const before = anchors.find(anchor => anchor.at > record.createdAt)?.block;
			inserts.push({ before, at: record.createdAt, note });
		}
		// Notes sharing an anchor go immediately before it, oldest first.
		inserts.sort((a, b) => a.at - b.at);
		for (const { before, note } of inserts) this.#mount(note, before);
		this.#notes = notes;
		const focus = this.#focus.peek();
		if (focus !== undefined && !notes.has(focus)) this.clearFocus();
	}

	#create(record: BtwHistoryRecord, folded: boolean): Note {
		const note: Note = { record: signal(record), folded: signal(folded), revision: signal(0) };
		this.#notes.set(record.id, note);
		return note;
	}

	#mount(note: Note, before?: TranscriptBlock): void {
		const id = note.record.peek().id;
		note.block = this.view.present(
			() =>
				BtwNote({
					record: note.record,
					showImages: () => this.view.assistantImagesVisible,
					folded: note.folded,
					active: this.focusComposer ? () => this.#focus() === id : undefined,
					revision: note.revision,
					host: this.#host,
				}),
			{ live: true, ...(before ? { before } : {}) },
		);
	}
}
