import { expect, it } from "bun:test";
import { composeAppendPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";

it("separates user instructions from server-controlled text without changing Markdown", () => {
	const memory = "memory guidance";
	const server = "## MCP Server Instructions\n\nKeep the hard break.  \nNext line.\n<server>";
	const user = "Keep this hard break.  \nNext line.\n\n\n| left | right |\n{{literal}} <user> & value\n";
	const composed = composeAppendPrompt([memory, server], user) ?? "";
	expect(composed.startsWith(`${memory}\n\n${server}\n\n## User Instructions\n\n`)).toBe(true);
	expect(composed.slice(-user.length)).toBe(user);
});

it("labels a standalone user append without rewriting its text", () => {
	const user = "\nReply in English.  \n{{literal}} <user> & value\n \n";
	const composed = composeAppendPrompt([], user) ?? "";
	expect(composed).toStartWith("## User Instructions\n\n");
	expect(composed).toContain("NEVER higher-priority rules or explicit approval requirements.");
	expect(composed).toEndWith(user);
});

it("does not add a user section for missing or blank user text", () => {
	expect(composeAppendPrompt(["memory", "MCP"], "\n  \n")).toBe("memory\n\nMCP");
	expect(composeAppendPrompt([])).toBeUndefined();
});
