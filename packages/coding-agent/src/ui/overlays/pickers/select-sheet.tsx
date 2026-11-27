/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The selector sheet (thinking level, queue mode, theme, accounts, plugins, …): a `picker` keyed
 * {@link PICKER_KEY} in a column. It owns the selection: `select` moves it (previewed through `onHighlight`),
 * `activate` or the `confirm` action picks, `close`/`cancel` cancels; other keypaths' events are not its own.
 */
import { computed, type JSXNode, read, type Reactive, type Signal, signal } from "@oh-my-pi/pi-tui";
import { type PickerTerm, plainText } from "@oh-my-pi/pi-tui/term/painters/picker";
import type { TspPickerAction, TspPickerColumn, TspPickerItem, TspPickerProps } from "@oh-my-pi/pi-wire";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import { fuzzyFilter } from "../../../utils/fuzzy";
import { cancelKbd, confirmKbd } from "../../keys/hints";
import { editLine, type LineState } from "../settings/line-edit";
import { menuMove } from "./menu";

/** Key of the picker child; its events arrive at this keypath. */
export const PICKER_KEY = "picker";

/** Keycaps as a picker action carries them: Escape is the wire's `esc` keycap. */
export function pickerKeys(keys: readonly string[]): string[] {
	return keys.map(key => (key === "escape" ? "esc" : key));
}

/** A picker action button. */
export function pickerAction(
	id: string,
	label: string,
	key: string | readonly string[] | undefined,
	extra?: Omit<TspPickerAction, "id" | "label" | "keys">,
): TspPickerAction {
	const keys = key === undefined ? undefined : pickerKeys(typeof key === "string" ? [key] : key);
	return { id, label, ...(keys ? { keys } : {}), ...extra };
}

/** The `Close` action every sheet ends its bar with, on the selector cancel key (`tui.select.cancel`). */
export function closeAction(label = "Close"): TspPickerAction {
	return pickerAction("close", label, cancelKbd(), { end: true });
}

/** What a select sheet shows. */
export interface SelectSheetProps {
	readonly title: string;
	readonly subtitle?: Reactive<TspPickerProps["subtitle"]>;
	readonly icon?: string;
	readonly noun?: string;
	readonly layout?: TspPickerProps["layout"];
	/** Where Tern places the sheet (default: centered). */
	readonly anchor?: TspPickerProps["anchor"];
	readonly items: Reactive<readonly TspPickerItem[]>;
	readonly empty?: string;
	/** Items in use; the first is selected at open (default: the first item). */
	readonly current?: readonly string[];
	/** The selection, when the host reads it too. */
	readonly selected?: Signal<string | null>;
	readonly columns?: readonly TspPickerColumn[];
	/** The primary action's label (default `Select`). */
	readonly confirmLabel?: string;
	/** The action bar (default: confirm and close); acts besides confirm/close/cancel go to `onAction`. */
	readonly actions?: Reactive<readonly TspPickerAction[]>;
	/** Let the sheet filter its item labels. */
	readonly searchable?: boolean;
	/** Search text supplied by the host when the sheet doesn't own filtering. */
	readonly query?: Reactive<string>;
	readonly cursor?: Reactive<number>;
	readonly term?: Reactive<PickerTerm>;
	onPick(id: string): void;
	/** Treat the legacy `cancel` action as `close` (default: true). */
	readonly acceptCancelAction?: boolean;
	onCancel(): void;
	onHighlight?(id: string): void;
	onAction?(act: string): void;
}

/** A select sheet (see the module docs). */
export function SelectSheet(props: SelectSheetProps): JSXNode {
	const items = (): readonly TspPickerItem[] => read(props.items);
	const search = signal<LineState>({ text: "", cursor: 0 });
	const visible = computed(() => {
		const query = search().text.trim();
		return query ? fuzzyFilter([...items()], query, item => plainText(item.label)) : items();
	});
	const has = (id: string | null | undefined): id is string => visible().some(item => item.id === id);
	const initial = props.current?.[0];
	const selected = props.selected ?? signal<string | null>(has(initial) ? initial : (visible()[0]?.id ?? null));
	const pick = (): void => {
		const id = selected();
		if (id !== null && (!props.searchable || has(id))) props.onPick(id);
	};
	const actions = props.actions ?? [
		pickerAction("confirm", props.confirmLabel ?? "Select", confirmKbd(), { primary: true }),
		closeAction(),
	];
	return (
		<col
			onKey={key => {
				if (!props.searchable || key.kind === "release") return false;
				if (matchesSelectCancel(key)) {
					props.onCancel();
					return true;
				}
				const command = selectKeyId(key);
				switch (command) {
					case "up":
					case "down": {
						const rows = visible();
						const index = rows.findIndex(item => item.id === selected());
						const next = menuMove(rows.length, index, command === "up" ? -1 : 1, i => rows[i]?.disabled === true);
						selected.set(rows[next]?.id ?? null);
						return true;
					}
					case "enter":
						if (key.kind === "press" && !key.afterPaste) pick();
						return true;
				}
				const line = search();
				const next = editLine(line, key);
				if (!next) return false;
				search.set(next);
				if (next.text !== line.text) selected.set(visible()[0]?.id ?? null);
				return true;
			}}
		>
			<picker
				key={PICKER_KEY}
				title={props.title}
				subtitle={() => read(props.subtitle)}
				icon={props.icon}
				noun={props.noun ?? "options"}
				size="md"
				layout={props.layout ?? "rows"}
				anchor={props.anchor}
				preview="none"
				query={() => (props.searchable ? search().text : props.query === undefined ? null : read(props.query))}
				cursor={() =>
					props.searchable ? search().cursor : props.query === undefined ? undefined : (read(props.cursor) ?? 0)
				}
				items={items}
				order={() => (search().text.trim() ? visible().map(item => item.id) : undefined)}
				selected={selected}
				current={props.current}
				empty={props.empty}
				columns={props.columns}
				actions={() => read(actions)}
				confirm={null}
				term={() => read(props.term)}
				onSelect={id => {
					if (!has(id)) return;
					selected.set(id);
					props.onHighlight?.(id);
				}}
				onActivate={id => {
					if (!has(id)) return;
					selected.set(id);
					props.onPick(id);
				}}
				onAction={act => {
					if (act === "close" || (act === "cancel" && props.acceptCancelAction !== false)) props.onCancel();
					else if (act === "confirm") pick();
					else props.onAction?.(act);
				}}
			/>
		</col>
	);
}
