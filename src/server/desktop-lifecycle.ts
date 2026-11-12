import type { PluginDesktopLifecycle } from "../core/plugin-learning-records.ts";

/** Total budget for all close handlers, below the desktop shell's own 30 s limit. */
export const BEFORE_CLOSE_DEADLINE_MS = 28_000;

type Handler = (signal: AbortSignal) => Promise<void>;

/**
 * Close handlers registered by plugins. The desktop shell asks the server to run
 * them once on a regular quit; one shared deadline aborts every handler's signal.
 */
export function createDesktopLifecycle(platform: NodeJS.Platform = process.platform) {
	const handlers = new Set<Handler>();
	let closing: Promise<{ completed: boolean }> | undefined;

	return {
		forPlugin(signal: AbortSignal): PluginDesktopLifecycle {
			return {
				version: 1,
				platform: platform === "win32" || platform === "linux" || platform === "darwin" ? platform : "linux",
				beforeClose(handler) {
					if (typeof handler !== "function") throw new Error("beforeClose needs a function");
					if (signal.aborted) return () => {};
					const entry: Handler = (abort) => Promise.resolve().then(() => handler(abort));
					handlers.add(entry);
					const remove = () => { handlers.delete(entry); };
					signal.addEventListener("abort", remove, { once: true });
					return remove;
				},
			};
		},
		/** Idempotent. Resolves when all handlers settled or the deadline passed. */
		runBeforeClose(deadlineMs = BEFORE_CLOSE_DEADLINE_MS): Promise<{ completed: boolean }> {
			closing ??= (async () => {
				const controller = new AbortController();
				let timer: ReturnType<typeof setTimeout> | undefined;
				const deadline = new Promise<false>((resolve) => {
					timer = setTimeout(() => { controller.abort(new Error("Close deadline reached")); resolve(false); }, deadlineMs);
				});
				// A failing handler must not delay or fail the others.
				const all = Promise.allSettled([...handlers].map((handler) => handler(controller.signal))).then(() => true as const);
				const completed = await Promise.race([all, deadline]);
				clearTimeout(timer);
				return { completed };
			})();
			return closing;
		},
	};
}

interface LifecycleGlobal { __lhDesktopLifecycle?: ReturnType<typeof createDesktopLifecycle> }

export function desktopLifecycle(): ReturnType<typeof createDesktopLifecycle> {
	const global = globalThis as typeof globalThis & LifecycleGlobal;
	return global.__lhDesktopLifecycle ??= createDesktopLifecycle();
}
