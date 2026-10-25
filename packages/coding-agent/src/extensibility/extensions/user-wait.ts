import { isRecord } from "@oh-my-pi/pi-utils";
import type { ExtensionUIContext } from "./types";

/** Runs a user dialog through its session, which tracks only waits without a deadline. */
export type UserWaitTracker = <T>(dialog: () => Promise<T>, timed?: boolean) => Promise<T>;

/** The {@link ExtensionUIContext} methods that wait for the user's answer. */
const DIALOGS: Record<string, true> = {
	select: true,
	searchSelect: true,
	confirm: true,
	input: true,
	editor: true,
	custom: true,
	askDialog: true,
	localAskDialog: true,
	formDialog: true,
	declinableFormDialog: true,
	approve: true,
	approveModelUpgrade: true,
};

type Method = (...args: unknown[]) => unknown;

/**
 * Run every user dialog through the session, which can refuse it before invoking the UI. A positive timeout
 * keeps the dialog on the agent clock. Members are read on every access, so replacing one changes the call.
 */
export function trackUserWaits(ui: ExtensionUIContext, track: UserWaitTracker): ExtensionUIContext {
	// Wrappers keep their identity while the member they wrap does.
	const methods = new Map<PropertyKey, { value: Method; method: Method }>();
	return new Proxy(ui, {
		get(target, property) {
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			const cached = methods.get(property);
			if (cached?.value === value) return cached.method;
			const method: Method = Object.hasOwn(DIALOGS, property)
				? (...args) =>
						track(
							() => value.apply(target, args),
							args.some(arg => isRecord(arg) && typeof arg.timeout === "number" && arg.timeout > 0),
						)
				: value.bind(target);
			methods.set(property, { value: value as Method, method });
			return method;
		},
	});
}
