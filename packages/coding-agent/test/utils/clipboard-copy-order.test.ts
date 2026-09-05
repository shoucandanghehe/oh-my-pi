import { describe, expect, it, vi } from "bun:test";
import { copyToClipboard } from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import * as natives from "@oh-my-pi/pi-natives/clipboard";
import type { Subprocess } from "bun";
import { fakeProcess, spySpawn, usePlatformEnv } from "../helpers/ucodingagen14";

const setPlatform = usePlatformEnv(["LANG", "LC_ALL", "TERMUX_VERSION", "WSL_DISTRO_NAME", "WSL_INTEROP"]);

describe("copyToClipboard on macOS", () => {
	it("copies Unicode and document headers in order without a locale-sensitive child process", async () => {
		setPlatform("darwin");
		const spawn = spySpawn();
		const copied: string[] = [];
		vi.spyOn(natives, "copyToClipboard").mockImplementation(text => {
			copied.push(text);
		});
		const values = ["привет — café", "%PDF-1.7\nnot a pdf", String.raw`{\rtf1 Literal \b bold\b0 text}`];
		await Promise.all(values.map(text => copyToClipboard(text)));
		expect(copied).toEqual(values);
		expect(spawn.spy).not.toHaveBeenCalled();
	});

	it("a lost clipboard claim does not block the next copy", async () => {
		setPlatform("darwin");
		let clipboard = "";
		vi.spyOn(natives, "copyToClipboard").mockImplementation(text => {
			if (text === "old") throw new Error("pasteboard ownership lost");
			clipboard = text;
		});
		await copyToClipboard("old");
		await copyToClipboard("new");
		expect(clipboard).toBe("new");
	});
});

describe("copyToClipboard on WSL", () => {
	it("writes Unicode host text over stdin and skips the local native write", async () => {
		setPlatform("linux");
		process.env.WSL_DISTRO_NAME = "Ubuntu";
		const text = "中文\n'quoted' $text";
		const spawn = spySpawn();
		const nativeCopy = vi.spyOn(natives, "copyToClipboard").mockImplementation(() => {});

		await copyToClipboard(text);

		expect(spawn.calls).toHaveLength(1);
		expect(spawn.calls[0]!.cmd[0]).toBe("powershell.exe");
		expect(spawn.calls[0]!.cmd).toContain("-Sta");
		expect(spawn.calls[0]!.options.stdin).toEqual(Buffer.from(text));
		expect(spawn.calls[0]!.cmd.join(" ")).not.toContain(text);
		expect(nativeCopy).not.toHaveBeenCalled();
	});

	it("keeps a newer fallback copy after a slower earlier host write", async () => {
		setPlatform("linux");
		process.env.WSL_DISTRO_NAME = "Ubuntu";
		let clipboard = "";
		const firstStarted = Promise.withResolvers<void>();
		const firstFinished = Promise.withResolvers<void>();
		const spawn = spySpawn(({ stdin }) => {
			if (stdin !== "older") return fakeProcess("", 1);
			firstStarted.resolve();
			return {
				...fakeProcess(),
				exited: firstFinished.promise.then(() => {
					clipboard = stdin;
					return 0;
				}),
			} as unknown as Subprocess;
		});
		vi.spyOn(natives, "copyToClipboard").mockImplementation(text => {
			clipboard = text;
		});
		const writes = [copyToClipboard("older"), copyToClipboard("newer")];
		try {
			await firstStarted.promise;
			expect(spawn.calls.map(call => call.stdin)).toEqual(["older"]);
		} finally {
			firstFinished.resolve();
			await Promise.all(writes);
		}
		expect(clipboard).toBe("newer");
	});
});
