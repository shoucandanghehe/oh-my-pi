import { describe, expect, it } from "bun:test";
import {
	inputBlocks,
	ledgerEntries,
	planTurn,
	replayPrompt,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type { Message, UserMessage } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, toolResultMessage } from "./helpers/uai2";

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

/** A finished agy turn: read a file, then answer. */
function turn(): Message[] {
	return [
		user("check foo"),
		assistantMessage([{ type: "toolCall", id: "agy_1", name: "read", arguments: { path: "foo" } }]),
		toolResultMessage("agy_1", "x".repeat(200)),
		assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" }),
	];
}

describe("antigravity-cli planTurn", () => {
	it("resumes the live conversation after omp prunes a tool result agy already received", () => {
		const messages = turn();
		const ledger = { entries: ledgerEntries(messages) };
		messages[2] = toolResultMessage("agy_1", "[Uneventful result elided]", { prunedAt: 1 });
		const next = user("commit and push the changes");

		expect(planTurn([...messages, next], ledger)).toEqual({ kind: "resume", toolResult: undefined, input: [next] });
	});

	it("reseeds when a tool result changes without being pruned or a pruned result belongs to another call", () => {
		const rewritten = turn();
		const ledger = { entries: ledgerEntries(rewritten) };
		rewritten[2] = toolResultMessage("agy_1", "different output");
		expect(planTurn([...rewritten, user("next")], ledger).kind).toBe("fresh");

		const foreign = turn();
		foreign[2] = toolResultMessage("agy_2", "[Uneventful result elided]", { prunedAt: 1 });
		expect(planTurn([...foreign, user("next")], ledger).kind).toBe("fresh");
	});
});

it("rejects unsupported media instead of sending it to ACP as an image", () => {
	const audio = { type: "audio" as const, data: "YXVkaW8=", mimeType: "audio/wav" };
	const video = { type: "video" as const, data: "dmlkZW8=", mimeType: "video/mp4" };
	expect(() => inputBlocks({ role: "user", content: [audio], timestamp: 0 })).toThrow("does not support audio input");
	expect(() =>
		replayPrompt([
			{ role: "toolResult", toolCallId: "a", toolName: "read", isError: false, content: [video], timestamp: 0 },
			{ role: "user", content: "continue", timestamp: 0 },
		]),
	).toThrow("does not support video input");
});
