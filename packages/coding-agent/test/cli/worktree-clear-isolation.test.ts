import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { clearWorktrees, listWorktrees } from "@oh-my-pi/pi-coding-agent/cli/worktree-cli";
import {
	ISOLATION_OWNER_FILE,
	RETAINED_BACKEND_FILE,
	writeIsolationOwner,
	writeRetainedBackend,
} from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import * as ovnfsClient from "@oh-my-pi/pi-coding-agent/ovnfs/client";
import * as ovnfsDaemon from "@oh-my-pi/pi-coding-agent/ovnfs/daemon";
import { OVNFS_CHECKOUT_FILE } from "@oh-my-pi/pi-coding-agent/ovnfs/task-record";
import { ovnfsWorkspace } from "@oh-my-pi/pi-coding-agent/task/ovnfs";
import { setWorktreesDir } from "@oh-my-pi/pi-utils";

// #6761: `omp worktree clear` (no `--all`) deletes only task-isolation sandboxes whose owner is gone;
// a live owner's sandbox holds a running subagent's uncaptured work.
describe("worktree clear task-isolation ownership", () => {
	let base: string;
	let savedEnv: string | undefined;

	beforeEach(async () => {
		base = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-clear-"));
		savedEnv = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(base);
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(async () => {
		setWorktreesDir(undefined);
		if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedEnv;
		vi.restoreAllMocks();
		await fs.rm(base, { recursive: true, force: true });
	});

	async function makeSandbox(name: string): Promise<string> {
		const dir = path.join(base, name);
		await fs.mkdir(path.join(dir, "m"), { recursive: true });
		await Bun.write(path.join(dir, "m", "work.txt"), "uncaptured\n");
		return dir;
	}

	/** A sandbox whose owner marker names a spawned-and-reaped pid, so `kill(pid, 0)` reports ESRCH. */
	async function deadOwnedSandbox(name: string): Promise<string> {
		const dir = await makeSandbox(name);
		const proc = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
		await proc.exited;
		await Bun.write(path.join(dir, ISOLATION_OWNER_FILE), JSON.stringify({ pid: proc.pid, id: name }));
		return dir;
	}

	const clear = () => clearWorktrees({ cwd: base, all: false, dryRun: false, json: true });
	const exists = (p: string): Promise<boolean> =>
		fs.stat(p).then(
			() => true,
			() => false,
		);

	it("keeps live-owned sandboxes and reclaims dead/markerless/corrupt ones", async () => {
		const live = await makeSandbox("tlive0001");
		await writeIsolationOwner(live, "live0001"); // marker names this test process
		const dead = await deadOwnedSandbox("tdead0002");
		const orphan = await makeSandbox("tnone0003"); // no marker at all (crashed pre-marker run)
		const corrupt = await makeSandbox("tbad00004");
		await Bun.write(path.join(corrupt, ISOLATION_OWNER_FILE), "{ not json");
		// Setup race: the live-owner marker is written before the backend materialises `m`.
		const pending = path.join(base, "tpend0005");
		await fs.mkdir(pending, { recursive: true });
		await writeIsolationOwner(pending, "pend0005");
		// Recycled pid: reassigned to this live process, but the recorded start-time token differs.
		const recycled = await makeSandbox("trecyc06");
		await Bun.write(
			path.join(recycled, ISOLATION_OWNER_FILE),
			JSON.stringify({ pid: process.pid, id: "recyc06", startToken: "not-the-current-token" }),
		);

		await clear();

		expect(await Bun.file(path.join(live, "m", "work.txt")).exists()).toBe(true);
		expect(await Promise.all([dead, orphan, corrupt, pending].map(exists))).toEqual([false, false, false, true]);
		// Windows has neither /proc start times nor `ps`, so the recycled pid is conservatively kept.
		expect(await exists(recycled)).toBe(process.platform === "win32");
	});

	it.each([
		{
			name: "unmounts a retained mounting-backend workspace before removal",
			sidecar: "overlay",
			stop: "ok",
			stopped: true,
			kept: false,
		},
		{
			name: "removes a sandbox without a retained-mount sidecar without unmounting",
			sidecar: "none",
			stop: "ok",
			stopped: false,
			kept: false,
		},
		{
			name: "keeps the workspace when its retained mount cannot stop",
			sidecar: "overlay",
			stop: "fail",
			stopped: true,
			kept: true,
		},
		{
			name: "keeps a workspace whose retained-mount metadata is unreadable",
			sidecar: "corrupt",
			stop: "ok",
			stopped: false,
			kept: true,
		},
	] as const)("$name", async ({ sidecar, stop, stopped, kept }) => {
		const retained = await deadOwnedSandbox("tret0007");
		if (sidecar === "overlay") await writeRetainedBackend(retained, natives.IsoBackendKind.Overlayfs);
		if (sidecar === "corrupt") await Bun.write(path.join(retained, RETAINED_BACKEND_FILE), "{ not json");
		const isoStopSpy = vi.spyOn(natives, "isoStop");
		if (stop === "ok") isoStopSpy.mockResolvedValue(undefined);
		else isoStopSpy.mockRejectedValue(new Error("umount EBUSY"));

		const { failed } = await clear();

		if (stopped) expect(isoStopSpy).toHaveBeenCalledWith(natives.IsoBackendKind.Overlayfs, path.join(retained, "m"));
		else expect(isoStopSpy).not.toHaveBeenCalled();
		if (stop === "fail") expect(failed).toBe(1);
		expect(await Bun.file(path.join(retained, "m", "work.txt")).exists()).toBe(kept);
		expect(await exists(retained)).toBe(kept);
	});

	it("does not traverse a retained child mount when reclaiming its orphan parent", async () => {
		setWorktreesDir(".worktrees");
		const cwd = path.join(base, "owner");
		const parent = path.join(cwd, ".worktrees", "tparent");
		const child = path.join(parent, "m", ".worktrees", "tchild.retained", "m");
		await Bun.write(path.join(child, "work.txt"), "recoverable child work\n");
		await writeRetainedBackend(path.dirname(child), natives.IsoBackendKind.Overlayfs);
		const stop = vi.spyOn(natives, "isoStop").mockResolvedValue();
		expect(await clearWorktrees({ cwd, all: false, dryRun: false, json: true })).toEqual({ removed: 0, failed: 1 });
		expect(stop).not.toHaveBeenCalled();
		expect(await Bun.file(path.join(child, "work.txt")).text()).toBe("recoverable child work\n");
	});

	it("retains an ovnfs checkout with nested worktrees while reusing its recovery slot", async () => {
		setWorktreesDir(".worktrees");
		const cwd = path.join(base, "owner");
		const checkout = path.join(base, "daemon", "parent");
		const replacement = path.join(base, "daemon", "replacement");
		await fs.mkdir(checkout, { recursive: true });
		vi.spyOn(ovnfsDaemon, "startDaemon").mockResolvedValue({
			socket: "fixture.socket",
		});
		const call = vi
			.spyOn(ovnfsClient, "callSocket")
			.mockResolvedValueOnce({ checkout: { name: "parent", path: checkout } })
			.mockResolvedValue({ checkout: { name: "replacement", path: replacement } });
		const open = ovnfsWorkspace("fixture-ovnfs");
		await open(path.join(base, "source"), "parent", cwd);
		const storage = path.join(cwd, ".worktrees");
		const [entry] = await fs.readdir(storage);
		const slot = path.join(storage, entry!);
		await Bun.write(path.join(checkout, ".worktrees", "child", "m", "work.txt"), "recoverable ovnfs child\n");
		expect(await clearWorktrees({ cwd, all: true, dryRun: false, json: true })).toEqual({ removed: 0, failed: 1 });
		await open(path.join(base, "source"), "parent", cwd);
		expect(call.mock.calls.map(args => args[1])).toEqual(["new", "new"]);
		const [retained] = (await fs.readdir(storage)).filter(name => name.startsWith(`${entry}.retained-`));
		expect((await Bun.file(path.join(storage, retained!, OVNFS_CHECKOUT_FILE)).json()).dir).toBe(checkout);
		expect((await Bun.file(path.join(slot, OVNFS_CHECKOUT_FILE)).json()).dir).toBe(replacement);
		expect(await Bun.file(path.join(checkout, ".worktrees", "child", "m", "work.txt")).text()).toBe(
			"recoverable ovnfs child\n",
		);
	});

	it("lists and clears only the relative base of the supplied cwd", async () => {
		setWorktreesDir(".worktrees");
		const first = path.join(base, "first");
		const second = path.join(base, "second");
		const orphan = path.join(first, ".worktrees", "orphan");
		const untouched = path.join(second, ".worktrees", "orphan");
		await fs.mkdir(orphan, { recursive: true });
		await fs.mkdir(untouched, { recursive: true });
		const log = vi.spyOn(console, "log").mockImplementation(() => {});

		await listWorktrees({ cwd: first, json: true });
		expect(JSON.parse(log.mock.calls.at(-1)![0])).toEqual([expect.objectContaining({ path: orphan, kind: "empty" })]);
		await clearWorktrees({ cwd: first, all: false, dryRun: true, json: true });
		expect(JSON.parse(log.mock.calls.at(-1)![0])).toEqual({ wouldRemove: [orphan] });
		expect(await fs.stat(orphan).then(stat => stat.isDirectory())).toBe(true);
		expect(await clearWorktrees({ cwd: first, all: false, dryRun: false, json: true })).toEqual({
			removed: 1,
			failed: 0,
		});
		await expect(fs.stat(orphan)).rejects.toThrow();
		expect(await fs.stat(untouched).then(stat => stat.isDirectory())).toBe(true);
	});
});

// Git links a checkout back with a relative gitdir under `worktree.useRelativePaths`. Resolved against the
// process cwd instead of the checkout, a live PR checkout looked untracked and `clear` deleted it.
describe("worktree clear PR checkouts", () => {
	let root: string;
	let savedEnv: string | undefined;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-clear-pr-"));
		savedEnv = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(path.join(root, "wt"));
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(async () => {
		setWorktreesDir(undefined);
		if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedEnv;
		vi.restoreAllMocks();
		await fs.rm(root, { recursive: true, force: true });
	});

	/** A PR checkout whose `.git` file links back to `repo` relatively; `tracked` keeps its admin dir. */
	async function relativeCheckout(name: string, tracked: boolean): Promise<string> {
		const adminDir = path.join(root, "repo", ".git", "worktrees", name);
		if (tracked) await Bun.write(path.join(adminDir, "HEAD"), `ref: refs/heads/${name}\n`);
		const dir = path.join(root, "wt", name);
		await Bun.write(path.join(dir, ".git"), `gitdir: ${path.relative(dir, adminDir)}\n`);
		return dir;
	}

	it("keeps a tracked checkout with a relative gitdir and still clears an untracked one", async () => {
		const live = await relativeCheckout("pr-live", true);
		const stale = await relativeCheckout("pr-stale", false);

		await clearWorktrees({ cwd: root, all: false, dryRun: false, json: true });

		expect(await Bun.file(path.join(live, ".git")).exists()).toBe(true);
		expect(await Bun.file(path.join(stale, ".git")).exists()).toBe(false);
	});
});
