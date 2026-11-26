import { afterEach, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

it("keeps the selected branch and its revisions connected through omitted metadata", async () => {
	installInMemoryRelay();
	const manager = SessionManager.inMemory();
	const priorId = manager.appendMessage({ role: "user", content: "prior", timestamp: Date.now() });
	const discardedId = manager.appendMessage({
		role: "assistant",
		content: [],
		stopReason: "stop",
		timestamp: Date.now(),
	} as unknown as AssistantMessage);
	await manager.discardEntryDurably(discardedId);
	const markerId = manager.getBranch().at(-1)!.id;
	manager.appendLabelChange(priorId, "not replicated");
	const original = manager.getEntry(priorId);
	if (original?.type !== "message") throw new Error("Expected the prior user entry");
	await manager.appendContextRevision([{ ...original, message: { role: "user", content: "revised", timestamp: 1 } }]);
	const revision = manager.getBranch().at(-1);
	if (revision?.type !== "context_revision") throw new Error("Expected the appended context revision");
	const reminderId = manager.appendMessage({ role: "developer", content: "retry", timestamp: Date.now() });

	const { ctx } = hostFixture();
	Object.assign(ctx, { sessionManager: manager });
	const guest = (await startHost(ctx)).join("replication test");
	await waitFor(() => guest.frames.some(frame => frame.t === "snapshot-chunk" && frame.final), "no snapshot");

	const replica = SessionManager.inMemory();
	for (const frame of guest.frames) {
		if (frame.t === "snapshot-chunk") for (const entry of frame.entries) replica.ingestReplicatedEntry(entry);
	}
	expect(replica.getBranch().map(entry => entry.id)).toEqual([priorId, markerId, revision.id, reminderId]);
	expect(replica.getEntry(discardedId)).toBeDefined();
	expect(replica.getEntry(priorId)).toMatchObject({ message: { content: "prior" } });
	expect(replica.buildSessionContext().messages[0]).toMatchObject({ content: "revised" });
	expect(markerId).not.toBe(discardedId);
});
