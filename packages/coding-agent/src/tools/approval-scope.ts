// A shell command can outlive the call that could show its approval. The execution signal is
// unique to that run and reaches every gate, even for SDK calls without an AgentToolContext.
const approvalSignals = new WeakMap<AbortSignal, AbortSignal>();

export function limitToolApprovals(signal: AbortSignal, until: AbortSignal): void {
	approvalSignals.set(signal, AbortSignal.any([signal, until]));
}

export function toolApprovalSignal(signal: AbortSignal | undefined): AbortSignal | undefined {
	return signal && (approvalSignals.get(signal) ?? signal);
}

/** Run a wrapped tool call. */
export function withToolApprovalScope<T>(run: () => T): T {
	return run();
}
