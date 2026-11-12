import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { createDesktopLifecycle } from "../src/server/desktop-lifecycle.ts";

const require = createRequire(import.meta.url);
const { createQuitGate, requestBeforeClose } = require("../electron/before-close.cjs");

test("close handlers run once, share one deadline and are removed with their plugin", async () => {
	const lifecycle = createDesktopLifecycle("win32");
	const plugin = new AbortController(), removed = new AbortController();
	const calls: string[] = [];
	let slowSignal: AbortSignal | undefined;
	const api = lifecycle.forPlugin(plugin.signal);
	assert.equal(api.platform, "win32");
	api.beforeClose(async () => { calls.push("fast"); });
	api.beforeClose(async () => { throw new Error("one handler fails"); });
	api.beforeClose((signal) => { slowSignal = signal; return new Promise(() => {}); });
	lifecycle.forPlugin(removed.signal).beforeClose(async () => { calls.push("disabled plugin"); });
	removed.abort();
	const first = lifecycle.runBeforeClose(50);
	assert.equal(lifecycle.runBeforeClose(50), first);
	assert.deepEqual(await first, { completed: false });
	assert.equal(slowSignal?.aborted, true);
	assert.deepEqual(calls, ["fast"]);
});

test("all settled handlers complete before the deadline", async () => {
	const lifecycle = createDesktopLifecycle("linux");
	lifecycle.forPlugin(new AbortController().signal).beforeClose(async () => {});
	assert.deepEqual(await lifecycle.runBeforeClose(1000), { completed: true });
});

test("the quit gate holds the first quit, absorbs repeats and quits after the hook", async () => {
	const done = Promise.withResolvers<void>();
	let quits = 0, hidden = 0, requests = 0;
	const gate = createQuitGate({
		request: async () => { requests++; await done.promise; return { completed: true }; },
		quit: () => { quits++; }, hideWindows: () => { hidden++; },
	});
	const event = () => { let prevented = false; return { preventDefault: () => { prevented = true; }, get prevented() { return prevented; } }; };
	const first = event();
	assert.equal(gate.beforeQuit(first, { enabled: true }), false);
	assert.equal(first.prevented, true);
	assert.equal(gate.beforeQuit(event(), { enabled: true }), false);
	done.resolve();
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual([requests, hidden, quits], [1, 1, 1]);
	assert.equal(gate.beforeQuit(event(), { enabled: true }), true);
});

test("a failing or timed-out hook still quits, and a disabled gate never waits", async () => {
	let quits = 0;
	const gate = createQuitGate({ request: async (signal: AbortSignal) => { await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))); }, quit: () => { quits++; }, hideWindows() {}, timeoutMs: 20 });
	assert.equal(gate.beforeQuit({ preventDefault() {} }, { enabled: false }), true);
	gate.beforeQuit({ preventDefault() {} }, { enabled: true });
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.equal(quits, 1);
});

test("the close request carries the desktop capability header", async () => {
	let seen: { url: string; init: RequestInit } | undefined;
	const result = await requestBeforeClose("http://127.0.0.1:4000", "s".repeat(64), AbortSignal.timeout(1000),
		async (url: string, init: RequestInit) => { seen = { url, init }; return Response.json({ completed: true }); });
	assert.deepEqual(result, { completed: true });
	assert.equal(seen?.url, "http://127.0.0.1:4000/api/desktop/before-close");
	assert.equal((seen?.init.headers as Record<string, string>)["x-learnharness-desktop"], "s".repeat(64));
});
