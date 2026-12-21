/** @jsxImportSource @oh-my-pi/pi-tui */
import { PtySession } from "@oh-my-pi/pi-natives";
import { type AnsiWorkspace, createSurface, effect } from "@oh-my-pi/pi-tui";
import { filterProcessEnv } from "@oh-my-pi/pi-utils";
import { resolveCliEntryCmd } from "../subprocess/worker-client";
import { PtyConsoleModel } from "../ui/overlays/panels/pty-console";
import { sanitizeErrorLine } from "./view-model/chrome/error-block";

/** Give the fork its own CLI, including command handlers, tool approvals and shutdown. */
export async function openPromotedSession(
	workspace: AnsiWorkspace,
	sessionFile: string,
	cwd: string,
	showError: (message: string) => void,
): Promise<boolean> {
	const started = Promise.withResolvers<boolean>();
	const opened = workspace.open(
		`fork:${sessionFile}`,
		(close, rows, columns) => {
			const pty = new PtySession();
			const size = { cols: columns(), rows: rows() };
			const model = new PtyConsoleModel("omp", size, {
				onInput: data => pty.write(data),
				onKill: () => pty.kill(),
				onResize: (cols, height) => pty.resize(cols, height),
			});
			const [application, ...args] = resolveCliEntryCmd();
			const env = filterProcessEnv(process.env);
			delete env.OMP_TUI_DEBUG;
			let disposed = false;
			const run = pty.startArgv(
				{ application: application!, args: [...args, "--restore", sessionFile], cwd, env, ...size },
				(error, chunk) => {
					if (disposed) return;
					if (error) showError(sanitizeErrorLine(error));
					else model.append(chunk);
				},
				error => (error ? started.reject(error) : started.resolve(true)),
			);
			void run
				.then(
					result => {
						model.complete({ ...result, exitCode: result.exitCode });
						if (!disposed && result.exitCode) showError(`Fork exited with code ${result.exitCode}`);
					},
					error => {
						model.complete({ exitCode: undefined, cancelled: false, timedOut: false });
						if (!disposed) showError(sanitizeErrorLine(error));
					},
				)
				.finally(() => {
					started.resolve(false);
					close();
				});
			return {
				surface: createSurface(() => {
					effect(() => {
						const cols = columns();
						const height = rows();
						if (cols && height) model.resize({ cols, rows: height });
					});
					return {
						dock: <col role="omp.session.pty" term={() => ({ rows: model.screen(), cursor: model.cursor() })} />,
					};
				}),
				intercept(event) {
					if (event.type === "paste") return model.paste(`\x1b[200~${event.paste.text}\x1b[201~`);
					return event.type === "key" && model.key(event.key);
				},
				dispose() {
					disposed = true;
					model.kill();
					model.dispose();
				},
			};
		},
		{ replace: "btw", label: "Main" },
	);
	return opened && started.promise;
}
