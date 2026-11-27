/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Messages queued while the agent works (`pendingMessages` slot): steering
 * messages (Enter) and those waiting for the turn to yield (Ctrl+Q).
 *
 * - Natively (role `omp.queue`): one pill per entry with a queue icon and
 *   a single-line label. Pending rows can restore that exact entry; views
 *   without per-entry edits keep their dequeue action.
 * - In a text terminal (`src/ui/styles/dock/queue.ts`): a blank row, then per
 *   group a muted `Steering · 1` heading over dim numbered rows, then the dim
 *   hint `└ ⌥↑ to edit`; every row cut to one line.
 */
import { type JSXNode, signal } from "@oh-my-pi/pi-tui";
import type { RichText } from "@oh-my-pi/pi-wire";
import { richTextToSpans } from "../../atoms";
import "../styles/dock";
import { kbdKeys } from "@oh-my-pi/pi-tui/theme/keys";
import { formatTooltipKey } from "../keys/hints";

/** Queued messages under one heading. */
export interface QueuedMessageGroup {
	/** Which queue the messages wait in; picks the heading and the native icon. */
	readonly kind: "steering" | "follow-up";
	readonly messages: readonly RichText[];
	/** Custom heading for queues held by compaction. */
	readonly label?: string;
	/** Per-chip actions when supplied; undefined slots cannot be edited. */
	readonly edits?: readonly (QueuedMessageEdit | undefined)[];
}

export interface QueuedMessageEdit {
	readonly id: string;
	restore(): void;
}

/** The heading of each kind of group. */
export const QUEUE_LABEL: Readonly<Record<QueuedMessageGroup["kind"], string>> = {
	steering: "Steering",
	"follow-up": "After yield",
};

/** What the band shows; the controller feeds it from the session queue. */
export class QueueModel {
	/** Groups in order; empty groups are skipped. */
	readonly groups = signal<readonly QueuedMessageGroup[]>([]);
	/** The `app.message.dequeue` key. */
	readonly dequeueKey = signal("alt+up");
	/** Default native Edit action for views without per-chip actions. */
	onEdit: (() => void) | undefined;
}

/** See the module docs. */
export function QueuedMessages(props: { readonly model: QueueModel }): JSXNode {
	const model = props.model;
	return () => {
		const groups = model.groups().filter(group => group.messages.length > 0);
		if (groups.length === 0) return undefined;
		const lines = { singleLine: true };
		const key = model.dequeueKey();
		const count = groups.reduce((sum, group) => sum + group.messages.length, 0);
		const title = `Edit  ${formatTooltipKey(key)}`;
		let first = true;
		const pills: JSXNode[] = [];
		for (const group of groups) {
			const label = group.label ?? QUEUE_LABEL[group.kind];
			group.messages.forEach((message, index) => {
				const edit = group.edits?.[index];
				const spans = richTextToSpans(message, lines);
				const lead = first && count > 1;
				first = false;
				pills.push(
					<row key={`${label}/${edit?.id ?? index}`} role="omp.queue.item" align="center" gap="sm" title={label}>
						<icon
							key="icon"
							name={group.kind === "steering" ? "send" : "clock"}
							role={`omp.queue.icon.${group.kind}`}
						/>
						<text
							key="text"
							{...(spans.some(span => span.s || span.href)
								? { spans }
								: { text: spans.map(span => span.t).join("") })}
							wrap="none"
							truncate="end"
							grow={1}
						/>
						{lead && (
							<badge
								key="count"
								text={`${count} queued`}
								title={`${count} messages queued`}
								role="omp.queue.count"
							/>
						)}
						{(edit || !group.edits) && (
							<row
								key="edit"
								role="omp.queue.edit"
								gap="xs"
								align="center"
								title={title}
								actions={{ click: "queue.edit" }}
								onAction={act => {
									if (act !== "queue.edit") return;
									if (edit) edit.restore();
									else model.onEdit?.();
								}}
							>
								<kbd keys={kbdKeys(key)} />
								<text text="Edit" />
							</row>
						)}
					</row>,
				);
			});
		}
		return (
			<col role="omp.queue" gap="xs" term={{ groups, key }}>
				{pills}
			</col>
		);
	};
}
