import {
	type ClipboardImage,
	copyToClipboard as nativeCopyToClipboard,
	readImageFromClipboard as nativeReadImageFromClipboard,
	readTextFromClipboard as nativeReadTextFromClipboard,
} from "@oh-my-pi/pi-natives/clipboard";
import { isSsh } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { activeTerminalDriver, writeTerminalSequence } from "@oh-my-pi/pi-tui/driver/session";
import { isWsl } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { SUPPORTED_IMAGE_MIME_TYPES } from "@oh-my-pi/pi-utils/mime";
import * as ptree from "@oh-my-pi/pi-utils/ptree";
import { OMP_RICHTEXT_MIME } from "../atoms/clipboard";
import MAC_FILE_URL_SCRIPT from "./mac-file-urls.applescript" with { type: "text" };

type SpawnCaptureOptions = { input?: string; timeoutMs?: number; env?: Record<string, string | undefined> };

/**
 * Capture clipboard output with a deadline independent of process exit and EOF.
 * A WSL bridge or descendant can keep pipes open after cancellation, so do
 * not wait for process-tree cleanup before rejecting the read or write.
 */
async function spawnCapture(cmd: string[], options: SpawnCaptureOptions & { encoding: "bytes" }): Promise<Uint8Array>;
async function spawnCapture(cmd: string[], options?: SpawnCaptureOptions): Promise<string>;
async function spawnCapture(
	cmd: string[],
	options: SpawnCaptureOptions & { encoding?: "bytes" } = {},
): Promise<string | Uint8Array> {
	const timeoutMs = options.timeoutMs ?? 2000;
	const child = ptree.spawn(cmd, {
		detached: true,
		stdin: options.input !== undefined ? Buffer.from(options.input) : "ignore",
		env: options.env,
	});
	const deadline = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		const error = new ptree.TimeoutError(timeoutMs, "");
		deadline.reject(error);
		child.kill(error, -1);
		// The native process walker may not see the WSL interop bridge.
		if (cmd[0] === "powershell.exe" && isWsl() && child.exitCode === null) {
			try {
				child.proc.kill("SIGKILL");
			} catch {
				// The managed timeout may have already reaped it.
			}
		}
	}, timeoutMs);
	// Register the caller's deadline first so cancelled pipes cannot turn
	// partial stdout into a success when the root has already exited.
	child.attachTimeout(timeoutMs);
	const capture = async () => {
		const bytes = options.encoding === "bytes" ? await child.bytes() : undefined;
		const { stdout } = await child.wait();
		return bytes ?? stdout;
	};
	try {
		return await Promise.race([capture(), deadline.promise]);
	} catch (error) {
		if (error instanceof ptree.TimeoutError) throw new Error(`${cmd[0]} timed out after ${timeoutMs}ms`);
		if (error instanceof ptree.Exception) {
			const detail = error.stderr.trim();
			throw new Error(`${cmd[0]} exited with code ${error.exitCode}${detail ? `: ${detail}` : ""}`);
		}
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

function hasDisplay(): boolean {
	return process.platform !== "linux" || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

/**
 * True when the clipboard this process reads is the one the user's terminal copies into.
 * Over SSH every backend reads a clipboard of the remote host (macOS `pbpaste`, the Windows host
 * behind WSL, Termux, a host-side X11/Wayland desktop). Even an X11-forwarded `DISPLAY` cannot be
 * trusted: a tmux session on the host keeps a stale `localhost:10.0` whose port a later SSH
 * session (possibly another user's) can own, so SSH never reads the system clipboard.
 */
export function isClipboardTerminalLocal(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isSsh(env);
}

/**
 * True when `pbcopy(1)` would type this text as a document instead of as text:
 * it sniffs the leading bytes and puts input opening with a PDF (`%PDF-`),
 * EPS (`%!PS`), or RTF (`{\rtf`) header on the pasteboard as that data type.
 * A code block or diff whose first line is such a header must not go through it,
 * or a plain-text paste target receives document data — or nothing.
 */
function isPasteboardTypedByHeader(text: string): boolean {
	return text.startsWith("%PDF-") || text.startsWith("%!PS") || text.startsWith("{\\rtf");
}

/**
 * Read file paths from the macOS pasteboard's `public.file-url` representation.
 *
 * Used to reach the Finder `Cmd+C` pasteboard (which exposes only file URLs,
 * no plain text or raw image bytes) so an image-file clipboard can be attached
 * via {@link handleImagePathPaste} instead of falling through to "Clipboard is
 * empty". Returns an empty array on non-darwin platforms, when AppleScript is
 * unavailable, or when the pasteboard holds no file URLs.
 */
export async function readMacFileUrlsFromClipboard(): Promise<string[]> {
	if (process.platform !== "darwin") return [];
	try {
		const stdout = await spawnCapture(["osascript", "-"], { input: MAC_FILE_URL_SCRIPT });
		return stdout
			.split(/\r?\n/)
			.map(line => line.trim())
			.filter(line => line.length > 0);
	} catch (error) {
		logger.warn("clipboard: failed to read macOS file URLs", { error: String(error) });
		return [];
	}
}

let pendingClipboardWrite = Promise.resolve();
let latestCopy = 0;

/**
 * Copy text to the system clipboard.
 *
 * Plain copies emit OSC 52 immediately (works over SSH/mosh), then attempt a
 * native clipboard copy for local sessions. On Termux, try `termux-clipboard-set` first.
 *
 * Rich copies write their plain fallback and enhanced formats together through
 * OSC 52 and OSC 5522 after the native write, which holds text alone. Skip the
 * delayed terminal write if another copy has superseded it.
 *
 * The terminal writes go through `writeTerminalSequence`, so they cannot tear
 * a TUI frame; from a worker thread they are skipped and only the native copy
 * runs.
 *
 * @param text - UTF-8 text to place on the clipboard.
 * @param options - Fullscreen selection can target the client terminal alone (SSH),
 * and request its active driver’s multiplexer envelope. Other callers keep their ordinary route.
 * `html` and `richText` carry the document's styled and structured flavors.
 */
export async function copyToClipboard(
	text: string,
	options?: { terminalOnly?: boolean; passthrough?: boolean; html?: string; richText?: string },
): Promise<void> {
	const copy = ++latestCopy;
	const rich = options?.html !== undefined || options?.richText !== undefined;
	if (!rich) copyThroughTerminal(text, options);
	// A selection made over SSH belongs to the client, never to a desktop on the server.
	if (!options?.terminalOnly) await copyNatively(text);
	// A newer plain copy may already have reached the terminal while native I/O was pending.
	if (rich && copy === latestCopy) copyThroughTerminal(text, options);
}

/** Raw bytes per OSC 5522 data packet: 4096 base64 characters each. */
const OSC5522_CHUNK = 3072;

/**
 * Copy through the terminal: OSC 52 with `text`, then, for a rich copy, an OSC
 * 5522 write of all offered formats. Each format's bytes travel in `wdata`
 * packets (the MIME type is base64 in their metadata); an empty `wdata` ends the write.
 */
function copyThroughTerminal(
	text: string,
	options?: { passthrough?: boolean; html?: string; richText?: string },
): void {
	if (!process.stdout.isTTY) return;
	let osc = `\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`;
	if (options?.html !== undefined || options?.richText !== undefined) {
		osc += "\x1b]5522;type=write\x07";
		for (const [mime, data] of [
			["text/plain", text],
			["text/html", options?.html],
			[OMP_RICHTEXT_MIME, options?.richText],
		] as const) {
			if (data === undefined) continue;
			const head = `\x1b]5522;type=wdata:mime=${Buffer.from(mime).toString("base64")};`;
			const bytes = Buffer.from(data);
			for (let at = 0; at < bytes.length; at += OSC5522_CHUNK) {
				osc += `${head}${bytes.subarray(at, at + OSC5522_CHUNK).toString("base64")}\x07`;
			}
		}
		osc += "\x1b]5522;type=wdata\x07";
	}
	const driver = options?.passthrough ? activeTerminalDriver() : null;
	const wrapped = driver?.passthrough(osc) ?? osc;
	// tmux may accept OSC 52 into its paste buffer even when passthrough is disabled.
	writeTerminalSequence(wrapped !== osc && driver?.capabilities.multiplexer === "tmux" ? osc + wrapped : wrapped);
}

/** The native half of {@link copyToClipboard}: best effort, for local sessions. */
async function copyNatively(text: string): Promise<void> {
	// Preserve invocation order across native writes and asynchronous platform bridges.
	const previous = pendingClipboardWrite;
	const completed = Promise.withResolvers<void>();
	pendingClipboardWrite = completed.promise;
	await previous;
	try {
		if (process.env.TERMUX_VERSION) {
			try {
				await spawnCapture(["termux-clipboard-set"], { input: text, timeoutMs: 5000 });
				return;
			} catch {
				// Fall through to native
			}
		}
		if (isWsl()) {
			try {
				await spawnCapture(
					["powershell.exe", "-NoProfile", "-NonInteractive", "-Sta", "-Command", POWERSHELL_COPY_SCRIPT],
					{ input: text, timeoutMs: POWERSHELL_TIMEOUT_MS },
				);
				return;
			} catch (error) {
				logger.warn("clipboard: Windows clipboard copy failed", { error: String(error) });
			}
		}
		// macOS: prefer `pbcopy` over the in-process AppKit write, mirroring the
		// read path which already shells out to `pbpaste`. An in-process
		// NSPasteboard write logs
		// `-[NSPasteboard _setData:forType:index:usesPboardTypes:] returns false`
		// straight to stderr whenever it loses pasteboard ownership — during
		// process teardown, or to another app that writes at the same moment. The
		// copy itself is best-effort and the failure is swallowed here, but the
		// AppKit line still lands in the user's terminal. The child's stderr is
		// kept off the terminal by spawnCapture, and `pbcopy` ships with every macOS.
		//
		// Two `pbcopy(1)` behaviours are worked around. It types input by sniffing
		// the leading bytes: text opening with a PDF, EPS, or RTF header lands on the
		// pasteboard as that document type instead of as text, so such text keeps
		// the in-process write. And it decodes stdin per `LANG`, defaulting to
		// ASCII when unset, which mangles non-ASCII input under `LANG=C` or a bare
		// launchd/SSH environment — so the child gets an explicit UTF-8 locale.
		if (process.platform === "darwin" && !isPasteboardTypedByHeader(text)) {
			try {
				await spawnCapture(["pbcopy"], {
					input: text,
					timeoutMs: 5000,
					env: { ...process.env, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
				});
				return;
			} catch {
				// Fall through to native.
			}
		}

		await nativeCopyToClipboard(text);
	} catch {
		// Ignore — clipboard copy is best-effort
	} finally {
		completed.resolve();
	}
}

const POWERSHELL_TIMEOUT_MS = 8000;

const POWERSHELL_COPY_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$text = [Console]::In.ReadToEnd()
if ($text.Length -eq 0) {
	[System.Windows.Forms.Clipboard]::Clear()
} else {
	[System.Windows.Forms.Clipboard]::SetText($text)
}
`;

export interface ClipboardContent {
	image: ClipboardImage | null;
	text: string;
	/** Finder file paths; empty on platforms without a file-URL reader. */
	fileUrls: string[];
}

// Use one STA startup and one data object for both representations. A
// successful empty clipboard is authoritative; a missing host bridge is not.
const POWERSHELL_CONTENT_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$data = [System.Windows.Forms.Clipboard]::GetDataObject()
$image = $null
$text = ''
if ($null -ne $data) {
	$img = $data.GetData([System.Windows.Forms.DataFormats]::Bitmap, $true)
	if ($null -ne $img) {
		$ms = New-Object System.IO.MemoryStream
		try {
			$img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
			$image = [Convert]::ToBase64String($ms.ToArray())
		} finally {
			$ms.Dispose()
			$img.Dispose()
		}
	} else {
		# Some applications register PNG without publishing a Windows bitmap.
		$png = $data.GetData('PNG', $false)
		if ($png -is [System.IO.MemoryStream]) {
			try {
				$image = [Convert]::ToBase64String($png.ToArray())
			} finally {
				$png.Dispose()
			}
		} elseif ($png -is [byte[]]) {
			$image = [Convert]::ToBase64String($png)
		}
	}
	$text = [string]$data.GetData([System.Windows.Forms.DataFormats]::UnicodeText, $true)
}
[Console]::Out.Write((@{ image = $image; text = $text } | ConvertTo-Json -Compress))
`;

async function readContentViaPowerShell(): Promise<ClipboardContent | null> {
	try {
		const stdout = await spawnCapture(
			["powershell.exe", "-NoProfile", "-NonInteractive", "-Sta", "-Command", POWERSHELL_CONTENT_SCRIPT],
			{ timeoutMs: POWERSHELL_TIMEOUT_MS },
		);
		let value: unknown;
		try {
			value = JSON.parse(stdout);
		} catch {
			// JSON parse errors may include clipboard text. Never log the payload.
			throw new Error("Invalid clipboard response from PowerShell");
		}
		if (
			typeof value !== "object" ||
			value === null ||
			!("image" in value) ||
			!("text" in value) ||
			(value.image !== null && typeof value.image !== "string") ||
			typeof value.text !== "string"
		) {
			throw new Error("Invalid clipboard response from PowerShell");
		}
		const data = value.image ? Buffer.from(value.image, "base64") : null;
		return {
			image: data?.byteLength ? { data, mimeType: "image/png" } : null,
			text: value.text.replaceAll("\r\n", "\n"),
			fileUrls: [],
		};
	} catch (error) {
		logger.warn("clipboard: Windows clipboard read failed", { error: String(error) });
		return null;
	}
}

// PowerShell one-liner that emits the clipboard text verbatim on stdout, or
// nothing when the clipboard holds no text. `[Console]::Out.Write` avoids the
// trailing newline Write-Output would add; output encoding is forced to UTF-8
// so non-ASCII text survives the interop boundary regardless of console
// codepage.
const POWERSHELL_TEXT_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
[Console]::Out.Write([string](Get-Clipboard -Raw))
`;

/**
 * Read clipboard text through Windows PowerShell — native win32 or the WSL
 * host over interop.
 *
 * Text-only callers need not transfer image bytes.
 *
 * Returns null when the bridge fails (WSL callers fall through to
 * wl-paste/xclip); an empty string is a successful "no text" read.
 */
async function readTextViaPowerShell(): Promise<string | null> {
	try {
		const stdout = await spawnCapture(
			["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", POWERSHELL_TEXT_SCRIPT],
			{ timeoutMs: POWERSHELL_TIMEOUT_MS },
		);
		return stdout.replaceAll("\r\n", "\n");
	} catch (error) {
		logger.warn("clipboard: powershell text read failed", { error: String(error) });
		return null;
	}
}

// wl-paste's "nothing to paste" messages: wl-clipboard 2.2+, then the 1.0–2.1 wording.
const WL_PASTE_NO_TEXT =
	/Nothing is copied|Clipboard content is not available as requested type|No selection|No suitable type of content copied/;

async function readTextFromX11Clipboard(): Promise<string> {
	try {
		return await spawnCapture(["xclip", "-selection", "clipboard", "-o"]);
	} catch {
		return await spawnCapture(["xsel", "--clipboard", "--output"]);
	}
}

/**
 * Read an image from the system clipboard.
 *
 * Returns null on Termux (no image clipboard support) or when no display
 * server is available (headless/SSH without forwarding). Native Windows trusts
 * the native reader's "no image" answer — it returns null only when no bitmap
 * format is on the clipboard, and throws when one is present but undecodable —
 * so `powershell.exe` starts only after a throw and a text-only clipboard never
 * waits on a cold PowerShell start. WSL reaches the host clipboard through
 * `powershell.exe`.
 *
 * @returns A supported image payload or null when no image is available.
 */
export async function readImageFromClipboard(): Promise<ClipboardImage | null> {
	if (process.env.TERMUX_VERSION) {
		return null;
	}

	if (isWsl()) {
		const content = await readContentViaPowerShell();
		if (content !== null) return content.image;
		// Only a failed bridge permits falling back to the Linux clipboard.
	}

	if (process.platform === "win32") {
		try {
			return (await nativeReadImageFromClipboard()) ?? null;
		} catch (err) {
			logger.warn("clipboard: native Windows image read failed", { error: String(err) });
			return (await readContentViaPowerShell())?.image ?? null;
		}
	}
	return readLocalImageFromClipboard();
}

async function readLocalImageFromClipboard(): Promise<ClipboardImage | null> {
	if (process.platform === "linux" && process.env.WAYLAND_DISPLAY) {
		try {
			const offeredMimeTypes = new Set((await spawnCapture(["wl-paste", "--list-types"])).split(/\r?\n/));
			for (const mimeType of SUPPORTED_IMAGE_MIME_TYPES) {
				if (!offeredMimeTypes.has(mimeType)) continue;
				const data = await spawnCapture(["wl-paste", "--type", mimeType], { encoding: "bytes" });
				if (data.byteLength > 0) return { data, mimeType };
			}
		} catch {
			// Fall through when wl-clipboard is absent or no advertised image payload can be read.
		}
	}

	if (!hasDisplay()) {
		return null;
	}

	try {
		return (await nativeReadImageFromClipboard()) ?? null;
	} catch (error) {
		// Some selection owners make the native image read throw instead of
		// reporting "no image" — e.g. an xclip-written text-only selection
		// (arboard: "Unknown error ... incorrect type received from clipboard").
		// Treat a failed image read as "no image" so the caller's smart-paste
		// text fallback still delivers the clipboard content.
		logger.warn("clipboard: failed to read clipboard image", { error: String(error) });
		return null;
	}
}

/**
 * Read plain text from the system clipboard.
 *
 * Native Windows reads through the native addon and only falls back to
 * `powershell.exe` when that read throws.
 */
export async function readTextFromClipboard(): Promise<string> {
	try {
		const p = process.platform;
		if (p === "darwin") {
			return await spawnCapture(["pbpaste"]);
		}
		if (p === "win32") {
			try {
				return ((await nativeReadTextFromClipboard()) ?? "").replaceAll("\r\n", "\n");
			} catch (err) {
				logger.warn("clipboard: native Windows text read failed", { error: String(err) });
				return (await readTextViaPowerShell()) ?? "";
			}
		}
		if (process.env.TERMUX_VERSION) {
			return await spawnCapture(["termux-clipboard-get"]);
		}
		if (isWsl()) {
			const text = await readTextViaPowerShell();
			if (text !== null) return text;
			// Bridge failed — fall through to the wl-paste/xclip paths below.
		}
		return await readLocalTextFromClipboard();
	} catch (error) {
		logger.warn("clipboard: failed to read clipboard text", { error: String(error) });
		return "";
	}
}

async function readLocalTextFromClipboard(): Promise<string> {
	try {
		const hasWaylandDisplay = Boolean(process.env.WAYLAND_DISPLAY);
		const hasX11Display = Boolean(process.env.DISPLAY);
		if (hasWaylandDisplay) {
			try {
				return await spawnCapture(["wl-paste", "--type", "text", "--no-newline"]);
			} catch (wlError) {
				if (hasX11Display) {
					try {
						return await readTextFromX11Clipboard();
					} catch (error) {
						// wl-paste found no text (empty or image-only clipboard), so the X11
						// tools failing too (often just a missing xsel) is not worth a warning.
						if (WL_PASTE_NO_TEXT.test(String(wlError))) return "";
						throw error;
					}
				}
			}
		} else if (hasX11Display) {
			return await readTextFromX11Clipboard();
		}
	} catch (error) {
		logger.warn("clipboard: failed to read clipboard text", { error: String(error) });
	}
	return "";
}

/**
 * Read smart-paste representations with one WSL PowerShell invocation.
 * A successful empty host clipboard never probes Linux. If the host bridge
 * fails, local readers remain available without retrying PowerShell.
 */
export async function readClipboardContent(): Promise<ClipboardContent> {
	if (!process.env.TERMUX_VERSION && isWsl()) {
		const content = await readContentViaPowerShell();
		if (content !== null) return content;
		const [image, text] = await Promise.all([readLocalImageFromClipboard(), readLocalTextFromClipboard()]);
		return { image, text, fileUrls: [] };
	}
	const [image, text, fileUrls] = await Promise.all([
		readImageFromClipboard(),
		readTextFromClipboard(),
		readMacFileUrlsFromClipboard(),
	]);
	return { image, text, fileUrls };
}
