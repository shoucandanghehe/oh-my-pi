/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { createRoot, resolveChildren, signal } from "@oh-my-pi/pi-tui";
import { Settings } from "../../../../src/config/settings";
import type { BtwNoteHost } from "../../../../src/modes/view-model/overlays/btw-note";
import type { BtwHistoryRecord } from "../../../../src/session/btw-history-model";
import { patchLatestBtwTurn } from "../../../../src/session/btw-turn";
import { BtwNote } from "../../../../src/ui/overlays/panels/btw-note";
import { encodeRawPng } from "../../../../src/utils/png-encode";
import { nodeAtKeypath } from "../harness";
import { BtwPanel, BtwPanelState } from "../../../../src/ui/overlays/panels/btw-panel";
import { Shell } from "../../../../src/ui/shell/index";
import { nativeShell } from "../../../helpers/native-shell";

const NOTE_BASE: BtwHistoryRecord = {
	id: "r1",
	leafId: null,
	question: "Why is `bun test` slow?",
	answer: "Because of **reasons**.\n<inject>Stop running the full suite.</inject>\nDone.",
	status: "complete",
	createdAt: 1,
	updatedAt: 1,
};
const NOTE_RUNNING: BtwHistoryRecord = { ...NOTE_BASE, answer: "", status: "running" };

test("streaming a follow-up keeps both turns' pictures", () => {
	const picture = (width: number): ImageContent => ({
		type: "image",
		mimeType: "image/png",
		data: encodeRawPng(new Uint8Array(width * 3), width, 1, 3).toString("base64"),
	});
	const record = signal<BtwHistoryRecord>({
		...NOTE_BASE,
		images: [picture(2)],
		followUps: [{ ...NOTE_RUNNING, images: [picture(3)] }],
	});
	const host: BtwNoteHost = { menu: () => [], injectState: () => undefined, canSteer: () => false, run: () => {} };
	createRoot(dispose => {
		try {
			const nodes = resolveChildren(() => (
				<BtwNote record={record} folded={() => false} foldKey={() => ""} host={host} />
			));
			const at = (path: string) => nodeAtKeypath(nodes()[0]!, path)?.props();
			expect(at("turn-0/0/#1")).toMatchObject({ w: 2, h: 1 });
			expect(at("turn-1/1/#1")).toMatchObject({ w: 3, h: 1 });
			record.set(patchLatestBtwTurn(record(), { answer: "More detail" }));
			expect(at("turn-1/2")).toMatchObject({ text: "More detail", stream: true });
			expect(at("turn-0/0/#1")).toMatchObject({ w: 2, h: 1 });
			expect(at("turn-1/1/#1")).toMatchObject({ w: 3, h: 1 });
		} finally {
			dispose();
		}
	});
});
test("the native BTW quick card routes its visible Copy and Close controls", async () => {
	await Settings.init({ inMemory: true });
	const shell = new Shell();
	const state = new BtwPanelState();
	const calls: string[] = [];
	await using ui = await nativeShell(shell);
	shell.dock.slot("btw").set(() => (
		<BtwPanel
			question="Where is this configured?"
			state={state}
			canFollowUp={() => false}
			onCopy={() => calls.push("copy")}
			onClose={() => calls.push("close")}
			onCancel={() => calls.push("cancel")}
		/>
	));
	const click = (action: string) => {
		const buttons = ui.children(ui.node("row", "actions"));
		const button = buttons.find(node => node.id.endsWith(`/${action}`))!;
		ui.click(button.k, action);
	};
	click("close");
	state.setAnswer("See settings.yml.");
	state.markComplete();
	click("copy");
	click("close");
	expect(calls).toEqual(["cancel", "copy", "close"]);
});
