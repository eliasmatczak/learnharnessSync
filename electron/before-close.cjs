"use strict";

/** The whole regular close waits at most this long for plugin close handlers. */
const BEFORE_CLOSE_TIMEOUT_MS = 30_000;

/**
 * Holds the first regular quit until the server ran plugin close handlers
 * (POST /api/desktop/before-close), then quits for real. A second quit request
 * while waiting is absorbed; later quits (and update installs) pass through.
 */
function createQuitGate({ request, quit, hideWindows, log = () => {}, timeoutMs = BEFORE_CLOSE_TIMEOUT_MS }) {
	let state = "idle"; // idle → waiting → done
	return {
		/** Call from app "before-quit". Returns true when the quit may proceed now. */
		beforeQuit(event, { enabled }) {
			if (state === "done" || !enabled) return true;
			event.preventDefault();
			if (state === "waiting") return false;
			state = "waiting";
			try { hideWindows(); } catch { /* Closing continues regardless. */ }
			const started = Date.now();
			Promise.resolve()
				.then(() => request(AbortSignal.timeout(timeoutMs)))
				.then(
					(result) => log(`before-close finished in ${Date.now() - started} ms${result?.completed === false ? " (deadline reached)" : ""}`),
					(error) => log(`before-close skipped: ${error?.message ?? error}`),
				)
				.finally(() => { state = "done"; quit(); });
			return false;
		},
		/** Skip the hook, e.g. for an update install that must quit immediately. */
		bypass() { state = "done"; },
	};
}

/** The server checks the per-launch desktop capability like any other API call. */
async function requestBeforeClose(origin, secret, signal, fetchImpl = fetch) {
	const response = await fetchImpl(`${origin}/api/desktop/before-close`, {
		method: "POST",
		headers: { "x-learnharness-desktop": secret },
		signal,
	});
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return response.json();
}

module.exports = { BEFORE_CLOSE_TIMEOUT_MS, createQuitGate, requestBeforeClose };
