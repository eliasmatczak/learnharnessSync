import fs from "node:fs";
import path from "node:path";
import type { PluginRecordDigest, PluginRecordKey, PluginRecordReceipt } from "../../core/plugin-learning-records.ts";
import { PLUGIN_ID_PATTERN } from "../../core/plugins.ts";
import { writeFileAtomicSync } from "../../store/atomic-write.ts";

/** A write is announced as `pending` before it starts and settled right after it. A
 * `pending` entry that survives a crash is settled by comparing the record's current
 * digest with the target, before the kind accepts edits again. */
export interface ReceiptEntry {
	key: PluginRecordKey;
	target: PluginRecordDigest | null;
	state: "pending" | "applied" | "not-applied";
}

const MAX_RECEIPTS = 10_000;

function invalid(file: string): never {
	throw new Error(`Invalid learning-record receipts: ${path.basename(file)}`);
}

/** Host-owned receipts for one plugin, outside the plugin's writable data directory. */
export function createReceiptStore(directory: string, pluginId: string) {
	if (!PLUGIN_ID_PATTERN.test(pluginId)) throw new Error("Invalid plugin id for receipts");
	const file = path.join(/* turbopackIgnore: true */ directory, `${pluginId}.json`);
	let entries: Map<string, ReceiptEntry> | undefined;

	function load(): Map<string, ReceiptEntry> {
		if (entries) return entries;
		entries = new Map();
		let raw: unknown;
		try { raw = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ file, "utf8")); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return entries;
			throw error;
		}
		if (typeof raw !== "object" || raw === null || (raw as { version?: unknown }).version !== 1) invalid(file);
		const list = (raw as { receipts?: unknown }).receipts;
		if (!Array.isArray(list)) invalid(file);
		for (const item of list) {
			if (!Array.isArray(item) || typeof item[0] !== "string" || typeof item[1] !== "object" || item[1] === null) invalid(file);
			const entry = item[1] as ReceiptEntry;
			if (typeof entry.key !== "string" || !(entry.target === null || typeof entry.target === "string") ||
				!["pending", "applied", "not-applied"].includes(entry.state)) invalid(file);
			entries.set(item[0], { key: entry.key, target: entry.target, state: entry.state });
		}
		return entries;
	}

	function save(): void {
		const current = load();
		// Bounded: the oldest settled receipts go first; pending ones are never dropped.
		for (const [id, entry] of current) {
			if (current.size <= MAX_RECEIPTS) break;
			if (entry.state !== "pending") current.delete(id);
		}
		fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
		writeFileAtomicSync(file, JSON.stringify({ version: 1, receipts: [...current] }), { mode: 0o600 });
	}

	return {
		has: (id: string) => load().has(id),
		get: (id: string) => load().get(id),
		pending(): Array<[string, ReceiptEntry]> {
			return [...load()].filter(([, entry]) => entry.state === "pending");
		},
		/** Durably record writes that are about to start. */
		announce(writes: ReadonlyArray<{ requestId: string; key: PluginRecordKey; target: PluginRecordDigest | null }>): void {
			const current = load();
			for (const { requestId, key, target } of writes) current.set(requestId, { key, target, state: "pending" });
			save();
		},
		settle(outcomes: ReadonlyMap<string, boolean>): void {
			if (!outcomes.size) return;
			const current = load();
			for (const [id, applied] of outcomes) {
				const entry = current.get(id);
				if (entry) entry.state = applied ? "applied" : "not-applied";
			}
			save();
		},
		receipt(id: string): PluginRecordReceipt {
			const entry = load().get(id);
			return entry?.state === "applied" || entry?.state === "not-applied" ? entry.state : "unknown";
		},
		forget(ids: readonly string[]): void {
			const current = load();
			let changed = false;
			for (const id of ids) if (current.get(id)?.state !== "pending" && current.delete(id)) changed = true;
			if (changed) save();
		},
	};
}

export type ReceiptStore = ReturnType<typeof createReceiptStore>;

/** Plugin ids that have a receipt file, for crash recovery across all plugins. */
export function receiptOwners(directory: string): string[] {
	try {
		return fs.readdirSync(/* turbopackIgnore: true */ directory)
			.filter((name) => name.endsWith(".json"))
			.map((name) => name.slice(0, -5))
			.filter((id) => PLUGIN_ID_PATTERN.test(id));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}
