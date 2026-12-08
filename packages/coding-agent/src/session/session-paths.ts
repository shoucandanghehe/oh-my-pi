import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import {
	getCustomSessionFilesDir,
	getSessionsDir,
	getTerminalSessionsDir,
	getWorktreesDir,
	hashPath,
	pathIsWithin,
	relativePathWithinNormalizedRoot,
	resolveEquivalentPath,
	isTestOnRealAgentDir,
	stripWindowsExtendedLengthPrefix,
} from "@oh-my-pi/pi-utils/dirs";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import * as logger from "@oh-my-pi/pi-utils/logger";
import type { Settings } from "../config/settings";
import { getTerminalId } from "../utils/ttyid";
import { worktreeFamily } from "../worktree/worktrees";
import type { SessionStorage } from "./session-storage";

function encodeLegacyAbsoluteSessionDirName(cwd: string): string {
	// Windows forbids `?` in names: an extended-length prefix must never reach a directory name.
	const resolvedCwd = path.resolve(stripWindowsExtendedLengthPrefix(cwd));
	return `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function encodeRelativeSessionDirName(prefix: string, relative: string): string {
	const encoded = relative.replace(/[/\\:]/g, "-");
	return encoded ? (prefix.endsWith("-") ? `${prefix}${encoded}` : `${prefix}-${encoded}`) : prefix;
}

/**
 * Recognize the short-lived hashed session dir names from 17.2.5–17.2.8.
 * New buckets normally keep the path spelling used to find old worktrees.
 */
function encodeHashedSessionDirName(canonicalCwd: string, scope: "home" | "tmp" | "abs"): string {
	const normalized = canonicalCwd.replaceAll("\\", "/");
	const readable = path
		.basename(canonicalCwd)
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(-80);
	const digest = Bun.SHA256.hash(normalized, "hex");
	return `${scope}-${readable || "project"}-${digest}`;
}

/** Whether `relative` (from `path.relative(root, target)`) stays at or inside `root`. */
function isRelativeWithin(relative: string): boolean {
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

interface DefaultSessionDirNames {
	canonicalDirName: string;
	encodedDirName: string;
	hashedDirName: string;
	/** Home-relative name a temp-root cwd got while home was checked first; migrated forward. */
	shadowedHomeDirName?: string;
	/** Hashed home-scoped name from before temp-root precedence. */
	shadowedHomeHashedDirName?: string;
	resolvedCwd: string;
}

function getDefaultSessionDirName(cwd: string): DefaultSessionDirNames {
	const resolvedCwd = path.resolve(stripWindowsExtendedLengthPrefix(cwd));
	const canonicalCwd = resolveEquivalentPath(resolvedCwd);
	// `resolveEquivalentPath` expands Windows 8.3 aliases, so a short `%TEMP%` and a long cwd compare equal.
	const canonicalHome = resolveEquivalentPath(os.homedir());
	const canonicalTempRoot = resolveEquivalentPath(os.tmpdir());
	const homeRelative = path.relative(canonicalHome, canonicalCwd);
	const tempRelative = path.relative(canonicalTempRoot, canonicalCwd);
	const inHome = isRelativeWithin(homeRelative);
	let encodedDirName: string;
	let shadowedHomeDirName: string | undefined;
	let shadowedHomeHashedDirName: string | undefined;
	let scope: "home" | "tmp" | "abs";
	// The temp root is checked first: it is the more specific root wherever it
	// nests inside home (Windows' `%USERPROFILE%\AppData\Local\Temp`).
	if (isRelativeWithin(tempRelative)) {
		encodedDirName = encodeRelativeSessionDirName("-tmp", tempRelative);
		if (inHome) {
			shadowedHomeDirName = encodeRelativeSessionDirName("-", homeRelative);
			shadowedHomeHashedDirName = encodeHashedSessionDirName(canonicalCwd, "home");
		}
		scope = "tmp";
	} else if (inHome) {
		encodedDirName = encodeRelativeSessionDirName("-", homeRelative);
		scope = "home";
	} else {
		encodedDirName = encodeLegacyAbsoluteSessionDirName(canonicalCwd);
		scope = "abs";
	}
	const hashedDirName = encodeHashedSessionDirName(canonicalCwd, scope);
	return {
		// Keep enough of the old name to find worktrees that have since been removed.
		// A 64-character hash and separator leave 190 bytes for a typical filename.
		canonicalDirName:
			Buffer.byteLength(encodedDirName) <= 190 ? `${encodedDirName}~${hashedDirName.slice(-64)}` : hashedDirName,
		encodedDirName,
		hashedDirName,
		shadowedHomeDirName,
		shadowedHomeHashedDirName,
		resolvedCwd,
	};
}

export function resolveManagedSessionRoot(sessionDir: string, cwd: string): string | undefined {
	return sessionDirNamesForCwd(cwd).has(path.basename(sessionDir)) ? path.dirname(sessionDir) : undefined;
}

/** The active bucket, followed by the read-only legacy buckets for this cwd. */
export function projectSessionDirs(cwd: string, sessionDir = sessionDirForCwd(cwd)): [string, ...string[]] {
	const root = resolveManagedSessionRoot(sessionDir, cwd);
	if (root === undefined) return [sessionDir];
	const active = sessionDirForCwd(cwd, root);
	const legacy = sessionDirNamesForCwd(cwd);
	legacy.delete(path.basename(active));
	return [active, ...[...legacy].map(name => path.join(root, name))];
}

/**
 * Default session directory for `cwd` under `sessionsRoot`, without creating it.
 * Symlink aliases to the same cwd share a bucket.
 */
export function sessionDirForCwd(cwd: string, sessionsRoot: string = getSessionsDir()): string {
	return path.join(sessionsRoot, getDefaultSessionDirName(cwd).canonicalDirName);
}

/** Current and legacy bucket names a project may already have on disk. */
export function sessionDirNamesForCwd(cwd: string): Set<string> {
	const names = getDefaultSessionDirName(cwd);
	const legacy = new Set([
		names.canonicalDirName,
		names.encodedDirName,
		encodeLegacyAbsoluteSessionDirName(names.resolvedCwd),
		encodeLegacyAbsoluteSessionDirName(resolveEquivalentPath(cwd)),
		names.hashedDirName,
	]);
	if (names.shadowedHomeDirName) legacy.add(names.shadowedHomeDirName);
	if (names.shadowedHomeHashedDirName) legacy.add(names.shadowedHomeHashedDirName);
	return legacy;
}

/** Session buckets for both backends, including removed worktrees whose sessions can be resumed. */
export async function worktreeSessionDirs(
	cwd: string,
	sessionDir: string,
	options: { settings?: Settings; stranded?: boolean } = {},
): Promise<string[]> {
	const sessionsRoot = resolveManagedSessionRoot(sessionDir, cwd);
	if (!sessionsRoot) return [];
	try {
		const family = await worktreeFamily(cwd, options.settings);
		if (!family) return [];
		const { primary, prefix, locations } = family;
		const owners = new Set([
			cwd,
			path.resolve(primary, prefix),
			...locations.map(item => path.resolve(item.root, prefix)),
		]);
		const dirs = new Set<string>();
		for (const owner of owners) {
			for (const dir of managedWorktreeSessionDirs(primary, prefix, sessionsRoot, owner)) dirs.add(dir);
		}
		if (getWorktreesDir(cwd) !== getWorktreesDir(primary)) {
			// /wt moves to the new checkout root, even when its owner was a subfolder.
			for (const dir of managedWorktreeSessionDirs(primary, "", sessionsRoot, cwd)) dirs.add(dir);
			if (!prefix) {
				const root = vcs.requireGit(cwd).info().repoRoot;
				for (let owner = path.dirname(root); pathIsWithin(primary, owner); owner = path.dirname(owner)) {
					const siblings = managedWorktreeSessionDirs(primary, "", sessionsRoot, owner);
					if (
						getWorktreesDir(owner) === path.dirname(root) &&
						pathIsWithin(owner, getWorktreesDir(owner)) &&
						getWorktreesDir(owner) !== owner &&
						projectSessionDirs(root, sessionDirForCwd(root, sessionsRoot)).some(dir => siblings.includes(dir))
					) {
						for (const dir of projectSessionDirs(owner, sessionDirForCwd(owner, sessionsRoot))) dirs.add(dir);
						for (const dir of siblings) dirs.add(dir);
						break;
					}
					if (path.dirname(owner) === owner) break;
				}
			}
		}
		for (const location of locations) {
			const locationCwd = path.resolve(location.root, prefix);
			for (const dir of projectSessionDirs(locationCwd, sessionDirForCwd(locationCwd, sessionsRoot))) {
				if (options.stranded && location.offline) dirs.delete(dir);
				else dirs.add(dir);
			}
		}
		for (const dir of projectSessionDirs(cwd, sessionDir)) dirs.delete(path.resolve(dir));
		return [...dirs];
	} catch (error) {
		logger.debug("Worktree session directory lookup failed", { cwd, error: String(error) });
		return [];
	}
}

/** Stand-in worktree name: encoding a path through it yields the name around any managed worktree's. */
const WORKTREE_NAME_PROBE = "{worktree}";

/**
 * Session directories for the `prefix` folder of agent-managed worktrees of
 * the repository at `primaryRoot`, matched by directory name. Those worktrees
 * live at `<worktree base>/<slug>-<hashPath(primaryRoot)>[-<n>]` (see
 * `createSessionWorktree` and `resolveAvailableWorktreePath`), so the match
 * needs no git metadata and survives the worktree's removal.
 */
function managedWorktreeSessionDirs(primaryRoot: string, prefix: string, sessionsRoot: string, cwd: string): string[] {
	// Encode against the canonical base: a live worktree's directory was named
	// from its realpath, and the probe path does not exist to be resolved.
	const probe = path.join(resolveEquivalentPath(getWorktreesDir(cwd)), WORKTREE_NAME_PROBE, prefix);
	const [head, tail] = getDefaultSessionDirName(probe).encodedDirName.split(WORKTREE_NAME_PROBE);
	if (tail === undefined) return [];
	// The name hashes the root as spelled when the worktree was made; a symlinked
	// spelling (macOS `/tmp` vs `/private/tmp`) hashes differently, so accept both.
	const hashes = new Set([hashPath(primaryRoot), hashPath(resolveEquivalentPath(primaryRoot))]);
	const name = new RegExp(`^[\\w.-]+-(?:${[...hashes].join("|")})(?:-\\d+)?$`);
	let entries: string[];
	try {
		entries = fs.readdirSync(sessionsRoot);
	} catch {
		return [];
	}
	const dirs: string[] = [];
	for (const entry of entries) {
		const encoded = entry.replace(/~[a-f0-9]{64}$/, "");
		if (encoded.length <= head.length + tail.length || !encoded.startsWith(head) || !encoded.endsWith(tail)) continue;
		if (name.test(encoded.slice(head.length, encoded.length - tail.length)))
			dirs.push(path.join(sessionsRoot, entry));
	}
	return dirs;
}

/** Ensure the current session bucket exists. Older buckets stay in place. */
export function computeDefaultSessionDir(
	cwd: string,
	storage: SessionStorage,
	sessionsRoot: string = getSessionsDir(),
): string {
	const sessionDir = sessionDirForCwd(cwd, sessionsRoot);
	storage.ensureDirSync(sessionDir);
	return sessionDir;
}

// =============================================================================
// Terminal breadcrumbs: maps terminal (TTY) -> last session file for --continue
// =============================================================================

/** Prefix for the optional cwd device+inode line in a terminal breadcrumb. */
const CWDSTAT_PREFIX = "cwdstat ";

export interface CwdIdentity {
	dev: string;
	ino: string;
}

/**
 * Snapshot the directory identity of `cwd` for later move detection.
 * A later path with the same device+inode is the same directory after rename.
 */
export function readCwdIdentity(cwd: string): CwdIdentity | undefined {
	try {
		const st = fs.statSync(path.resolve(cwd), { bigint: true });
		if (!st.isDirectory()) return undefined;
		return { dev: st.dev.toString(), ino: st.ino.toString() };
	} catch {
		return undefined;
	}
}

/**
 * True when `targetCwd` is the same directory that `cwdIdentity` was recorded
 * from — i.e. the project was renamed or moved, not merely deleted/unmounted.
 * Missing identity (legacy breadcrumb, or cwd absent at write time) is not evidence.
 *
 * Same-filesystem `mv` and `git worktree move` preserve `dev`+`ino` and qualify.
 * A cross-filesystem `mv` is copy+unlink (new inode, possibly new `dev`) and
 * therefore returns false — that is intentional. Absence is not a move; we
 * would rather leave the session in the original bucket than steal it into an
 * unrelated continue cwd (#11565).
 */
export function hasPositiveMovedProjectEvidence(cwdIdentity: CwdIdentity | undefined, targetCwd: string): boolean {
	if (!cwdIdentity) return false;
	const target = readCwdIdentity(targetCwd);
	return target !== undefined && target.dev === cwdIdentity.dev && target.ino === cwdIdentity.ino;
}

function parseBreadcrumbExtras(lines: string[]): {
	fresh: boolean;
	cwdIdentity: CwdIdentity | undefined;
} {
	let fresh = false;
	let cwdIdentity: CwdIdentity | undefined;
	for (const extra of lines.slice(2)) {
		if (extra === "fresh") {
			fresh = true;
			continue;
		}
		if (extra.startsWith(CWDSTAT_PREFIX)) {
			const [dev, ino] = extra.slice(CWDSTAT_PREFIX.length).split(" ");
			if (dev && ino) cwdIdentity = { dev, ino };
		}
	}
	return { fresh, cwdIdentity };
}

/** A terminal breadcrumb's recorded fields, before any check against the filesystem. */
export interface ParsedTerminalBreadcrumb {
	cwd: string;
	/** As recorded; a relative path resolves against `cwd`. */
	sessionFile: string;
	fresh: boolean;
	cwdIdentity: CwdIdentity | undefined;
}

/** Parse breadcrumb file content; null when it lacks the cwd and session lines. */
export function parseTerminalBreadcrumb(content: string): ParsedTerminalBreadcrumb | null {
	const lines = content.trim().split("\n");
	if (lines.length < 2) return null;
	return { cwd: lines[0], sessionFile: lines[1], ...parseBreadcrumbExtras(lines) };
}

/**
 * Storage facts about the writing session manager that decide whether the
 * custom-files registry can usefully record its transcript.
 *
 * A transcript under another agent dir's managed root still needs its marker:
 * the manager writes blobs to the current agent dir's store, and only that
 * agent dir's gc decides their reachability, which never scans the other root.
 */
export interface CustomSessionFileScope {
	/**
	 * The session lives in a non-filesystem storage backend. A marker names a
	 * local path gc reads from disk, so it would only ever dangle.
	 */
	remoteStorage?: boolean;
}

/**
 * Overwrite `file` with `content` unless it already holds exactly that, so
 * re-recording an unchanged pointer costs a read instead of a disk write.
 */
function writeIfChangedSync(file: string, content: string): void {
	try {
		if (fs.readFileSync(file, "utf8") === content) return;
	} catch {
		// Missing or unreadable: write it below.
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
}

/**
 * Whether the garbage collector's recursive `*.jsonl` scan of the sessions root reaches `file`:
 * a JSONL transcript under that root with no dot-leading path segment, since the scan skips dot
 * entries. Anything else needs a marker to stay visible to the collector.
 */
function isFoundByManagedScan(file: string): boolean {
	if (!file.endsWith(".jsonl")) return false;
	const root = getSessionsDir();
	try {
		const present = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!present) {
			// A lazy transcript in an ordinary root/bucket needs no realpath: aliases
			// at or above root are shared by the scan. A dangling leaf link is not absent.
			const bucket = path.dirname(file);
			if (path.dirname(bucket) === root && !fs.lstatSync(bucket, { throwIfNoEntry: false })?.isSymbolicLink()) {
				return !path.basename(bucket).startsWith(".") && !path.basename(file).startsWith(".");
			}
		}

		const realRoot = fs.realpathSync(root);
		let existing = file;
		if (!present) {
			// Keep markers for missing custom paths. For a candidate under the physical
			// root, check its nearest existing ancestor so a bucket link cannot escape.
			if (relativePathWithinNormalizedRoot(realRoot, file) === null) return false;
			do {
				if (path.basename(existing).startsWith(".")) return false;
				const parent = path.dirname(existing);
				if (parent === existing) return false;
				existing = parent;
			} while (!fs.lstatSync(existing, { throwIfNoEntry: false }));
		}
		const relative = relativePathWithinNormalizedRoot(realRoot, fs.realpathSync(existing));
		if (relative === null || relative.startsWith(".") || relative.includes(`${path.sep}.`)) return false;
		return !present || relative.endsWith(".jsonl");
	} catch {
		// Inaccessible entries or dangling links are not provably covered by the scan.
		return false;
	}
}

/**
 * Record a session's exact file in the persistent custom-files registry when
 * the managed-root glob scan cannot fully account for it. Idempotent: the
 * marker is keyed by a hash of the resolved file, and its content is the
 * absolute path. Best-effort — a failure here must never break session
 * creation.
 *
 * `sessionFile` may be relative (e.g. `--session .omp-sessions/work`); it is
 * resolved against the recorded `cwd`, matching how the breadcrumb stores it.
 */
function recordCustomSessionFile(cwd: string, sessionFile: string, scope: CustomSessionFileScope | undefined): void {
	if (scope?.remoteStorage) return;
	// Suites' temp transcripts would otherwise pile up as dangling markers in the real registry,
	// which `omp mv` and gc scan in full.
	if (isTestOnRealAgentDir()) return;
	try {
		const resolvedSessionFile = path.resolve(cwd, sessionFile);
		if (isFoundByManagedScan(resolvedSessionFile)) return;
		writeIfChangedSync(path.join(getCustomSessionFilesDir(), hashPath(resolvedSessionFile)), resolvedSessionFile);
	} catch (err) {
		if (!isEnoent(err)) logger.debug("Custom session file record failed", { err });
	}
}

/**
 * Write a breadcrumb linking the current terminal to a session file.
 * The breadcrumb contains the cwd and session path so --continue can
 * find "this terminal's last session" even when running concurrent instances.
 *
 * `fresh` marks a freshly minted, lazy session whose JSONL is not yet
 * materialized. A fresh breadcrumb is honored by
 * {@link readTerminalBreadcrumbEntry} even when its target file is still absent,
 * so a same-terminal relaunch does not fall back to an older transcript. Explicit
 * `SessionManager.newSession()` boundaries are materialized and therefore also
 * survive relaunches whose terminal identity changed. Once any lazy session
 * materializes, the caller rewrites the breadcrumb with `fresh:false` so a later
 * external delete is still treated as a genuinely stale crumb.
 *
 * When `cwd` exists, the breadcrumb also records its device+inode so
 * `--continue` can tell a rename/move from a deleted or unmounted path.
 *
 * `scope` describes the writing manager's storage so the custom-files registry
 * skips transcripts a marker cannot help gc read (see {@link CustomSessionFileScope}).
 */
export function writeTerminalBreadcrumb(
	cwd: string,
	sessionFile: string,
	fresh = false,
	scope?: CustomSessionFileScope,
): void {
	// Persist session files the managed-root glob scan cannot fully account for,
	// regardless of terminal identity. Storage GC needs the exact path after the
	// per-terminal breadcrumb is overwritten by a later session.
	recordCustomSessionFile(cwd, sessionFile, scope);

	const terminalId = getTerminalId();
	if (!terminalId) return;

	const breadcrumbFile = path.join(getTerminalSessionsDir(), terminalId);
	const extras: string[] = [];
	if (fresh) extras.push("fresh");
	const identity = readCwdIdentity(cwd);
	if (identity) extras.push(`${CWDSTAT_PREFIX}${identity.dev} ${identity.ino}`);
	const extraBlock = extras.length > 0 ? `${extras.join("\n")}\n` : "";
	const content = `${cwd}\n${sessionFile}\n${extraBlock}`;
	// Synchronous + best-effort. Infrequent (session create/switch/reset, never
	// per-append), and writing in order matters: a lazy fresh-session crumb is
	// re-stamped non-fresh the instant the session materializes, so an async
	// fire-and-forget could land the two writes out of order and leave a
	// materialized session marked fresh. Re-recording the same session (resume,
	// cwd re-adoption) leaves an identical crumb alone instead of rewriting it.
	try {
		writeIfChangedSync(breadcrumbFile, content);
	} catch (err) {
		if (!isEnoent(err)) logger.debug("Terminal breadcrumb write failed", { err });
	}
}

export interface TerminalBreadcrumb {
	cwd: string;
	sessionFile: string;
	/** The recorded session file exists on disk right now. */
	exists: boolean;
	/** Recorded as a `/new` fresh-session boundary whose JSONL may not exist yet. */
	fresh: boolean;
	/** Device+inode of `cwd` when the breadcrumb was written, if that path existed. */
	cwdIdentity?: CwdIdentity;
}

/**
 * Read the raw terminal breadcrumb for the current terminal.
 * Returns the recorded cwd + session file regardless of whether the recorded
 * cwd still matches the current one. Callers decide how to interpret a cwd
 * mismatch (e.g. a moved/renamed worktree).
 *
 * A missing target file yields `null` UNLESS the breadcrumb is a `fresh`
 * boundary — a lazy session whose JSONL was never written — in which case the
 * entry is returned with `exists:false` so the caller can distinguish it from a
 * genuinely stale/deleted breadcrumb.
 */
export async function readTerminalBreadcrumbEntry(): Promise<TerminalBreadcrumb | null> {
	const terminalId = getTerminalId();
	if (!terminalId) return null;

	try {
		const breadcrumbFile = path.join(getTerminalSessionsDir(), terminalId);
		const parsed = parseTerminalBreadcrumb(await Bun.file(breadcrumbFile).text());
		if (!parsed) return null;
		const { cwd: breadcrumbCwd, sessionFile, fresh, cwdIdentity } = parsed;

		const stat = fs.statSync(sessionFile, { throwIfNoEntry: false });
		const exists = stat?.isFile() === true;
		// A materialized target resumes normally; a missing target is honored only
		// for a never-written lazy fresh-session boundary.
		if (exists || fresh) return { cwd: breadcrumbCwd, sessionFile, exists, fresh, cwdIdentity };
	} catch (err) {
		if (!isEnoent(err)) logger.debug("Terminal breadcrumb read failed", { err });
		// Breadcrumb doesn't exist or is corrupt — fall through
	}
	return null;
}
