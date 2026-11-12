import { createHash } from "node:crypto";
import {
	PLUGIN_RECORD_KINDS,
	type PluginLearningRecordProvider, type PluginLearningRecords, type PluginRecord, type PluginRecordChange,
	type PluginRecordChangeResult, type PluginRecordKey, type PluginRecordKind, type PluginRecordKindRead,
} from "../../core/plugin-learning-records.ts";
import { createReceiptStore, receiptOwners, type ReceiptStore } from "./receipts.ts";

export const RECORD_KEY = /^(chat|graph|source|flashcard):[^\u0000-\u001f]{1,500}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export const DEFAULT_MAX_CONTENT_BYTES: Readonly<Record<PluginRecordKind, number>> = Object.freeze({
	chat: 32 * 1024 * 1024,
	graph: 4 * 1024 * 1024,
	// A 25 MB import as base64 inside JSON.
	source: 36 * 1024 * 1024,
	flashcard: 4 * 1024 * 1024,
});

export function digestRecordContent(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

export function kindOf(key: string): PluginRecordKind | undefined {
	return RECORD_KEY.test(key) ? key.slice(0, key.indexOf(":")) as PluginRecordKind : undefined;
}

function isRecord(value: unknown): value is PluginRecord {
	return typeof value === "object" && value !== null && typeof (value as PluginRecord).content === "string" &&
		((value as PluginRecord).editedAt === undefined || typeof (value as PluginRecord).editedAt === "string");
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export interface LearningRecordServiceOptions {
	/** Kinds the host owns itself. */
	providers: Partial<Record<PluginRecordKind, PluginLearningRecordProvider>>;
	/** Host-owned receipt storage, outside every plugin data directory. */
	receiptsDirectory: string;
	maxContentBytes?: Readonly<Record<PluginRecordKind, number>>;
}

/**
 * Routes versioned record access to the provider of each kind. Writes from all
 * plugins run one at a time, so read-compare-write steps never interleave.
 */
export function createLearningRecordService(options: LearningRecordServiceOptions) {
	/** Ready providers (after crash recovery); `registered` also holds those still recovering. */
	const providers = new Map<PluginRecordKind, PluginLearningRecordProvider>();
	const registered = new Map<PluginRecordKind, PluginLearningRecordProvider>();
	const hostKinds = new Set<PluginRecordKind>();
	const maxContentBytes = options.maxContentBytes ?? DEFAULT_MAX_CONTENT_BYTES;
	const stores = new Map<string, ReceiptStore>();
	const waiters = new Set<() => void>();
	let queue: Promise<unknown> = Promise.resolve();

	const store = (pluginId: string) => {
		let receipts = stores.get(pluginId);
		if (!receipts) stores.set(pluginId, receipts = createReceiptStore(options.receiptsDirectory, pluginId));
		return receipts;
	};
	const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
		const run = queue.then(work, work);
		queue = run.catch(() => {});
		return run;
	};

	async function readKind(kind: PluginRecordKind): Promise<PluginRecordKindRead> {
		const provider = providers.get(kind);
		if (!provider) return { status: "unavailable", reason: "No provider is registered for this kind." };
		try {
			const result = await provider.read();
			if (result.status !== "available") return result;
			for (const key of result.records.keys()) {
				if (kindOf(key) !== kind) throw new Error(`Provider returned a record outside its kind: ${key}`);
			}
			return result;
		} catch (error) {
			return { status: "unavailable", reason: message(error) };
		}
	}

	/** Settle writes a crash left pending, before the kind is used again. */
	async function recover(kind: PluginRecordKind): Promise<void> {
		const owners = receiptOwners(options.receiptsDirectory).map((id) => store(id));
		const pending = owners.map((receipts) => [receipts, receipts.pending().filter(([, entry]) => kindOf(entry.key) === kind)] as const)
			.filter(([, entries]) => entries.length);
		if (!pending.length) return;
		const read = await readKind(kind);
		if (read.status !== "available") return; // Stay pending; receipts report "unknown" meanwhile.
		for (const [receipts, entries] of pending) {
			receipts.settle(new Map(entries.map(([id, entry]) => {
				const current = read.records.get(entry.key);
				return [id, (current ? digestRecordContent(current.content) : null) === entry.target];
			})));
		}
	}

	function register(kind: PluginRecordKind, provider: PluginLearningRecordProvider, host: boolean): () => void {
		if (!PLUGIN_RECORD_KINDS.includes(kind)) throw new Error(`Unknown learning-record kind: ${kind}`);
		if (hostKinds.has(kind)) throw new Error(`The host provides ${kind} records itself`);
		if (registered.has(kind)) throw new Error(`${kind} records are already provided`);
		if (!provider || typeof provider.read !== "function" || typeof provider.apply !== "function" || typeof provider.isBusy !== "function") {
			throw new Error("A learning-record provider needs read, isBusy and apply");
		}
		let disposed = false;
		if (host) hostKinds.add(kind);
		registered.set(kind, provider);
		// Recovery precedes availability, so no consumer sees an unsettled receipt as "not applied".
		void exclusive(async () => {
			if (disposed) return;
			providers.set(kind, provider);
			try { await recover(kind); } catch { /* Receipts stay pending and read as "unknown". */ }
			for (const wake of [...waiters]) wake();
		});
		return () => {
			disposed = true;
			if (registered.get(kind) === provider) registered.delete(kind);
			if (providers.get(kind) === provider) providers.delete(kind);
		};
	}

	for (const kind of PLUGIN_RECORD_KINDS) {
		const provider = options.providers[kind];
		if (provider) register(kind, provider, true);
	}

	const settled = () => queue;

	async function applyChanges(pluginId: string, changes: readonly PluginRecordChange[], signal?: AbortSignal): Promise<PluginRecordChangeResult[]> {
		if (!Array.isArray(changes)) throw new Error("apply expects an array of changes");
		const receipts = store(pluginId);
		const results = new Array<PluginRecordChangeResult>(changes.length);
		const byKind = new Map<PluginRecordKind, number[]>();
		const seen = new Set<string>();
		changes.forEach((change, index) => {
			const key = change?.key as PluginRecordKey, requestId = change?.requestId as string;
			const reject = (reason: string) => { results[index] = { key, requestId, outcome: "rejected", reason }; };
			const kind = typeof key === "string" ? kindOf(key) : undefined;
			if (!kind) return reject("Invalid record key.");
			if (typeof requestId !== "string" || !UUID.test(requestId)) return reject("requestId must be a UUID.");
			if (seen.has(requestId) || receipts.has(requestId)) return reject("requestId was already used.");
			seen.add(requestId);
			if (!(change.expected === null || (typeof change.expected === "string" && DIGEST.test(change.expected)))) return reject("expected must be a digest or null.");
			if (!(change.next === null || isRecord(change.next))) return reject("next must be a record or null.");
			if (change.next && Buffer.byteLength(change.next.content, "utf8") > maxContentBytes[kind]) return reject("Record exceeds the size limit.");
			const list = byKind.get(kind);
			if (list) list.push(index); else byKind.set(kind, [index]);
		});

		for (const [kind, indexes] of byKind) {
			const provider = providers.get(kind);
			if (!provider || signal?.aborted) {
				for (const i of indexes) results[i] = { key: changes[i]!.key, requestId: changes[i]!.requestId, outcome: "deferred", reason: "unavailable" };
				continue;
			}
			const batch = indexes.map((i) => changes[i]!);
			receipts.announce(batch.map(({ requestId, key, next }) => ({ requestId, key, target: next ? digestRecordContent(next.content) : null })));
			let outcomes: Awaited<ReturnType<PluginLearningRecordProvider["apply"]>>;
			try {
				outcomes = await provider.apply(batch.map(({ key, expected, next }) => ({ key, expected, next })));
			} catch {
				// Some writes may have landed before the failure: decide by the current digests.
				await recover(kind).catch(() => {});
				indexes.forEach((i) => {
					const change = changes[i]!;
					results[i] = receipts.receipt(change.requestId) === "applied"
						? { key: change.key, requestId: change.requestId, outcome: "applied", digest: change.next ? digestRecordContent(change.next.content) : null }
						: { key: change.key, requestId: change.requestId, outcome: "deferred", reason: "unavailable" };
				});
				continue;
			}
			const byKey = new Map(outcomes.map((outcome) => [outcome.key, outcome]));
			const settledNow = new Map<string, boolean>();
			indexes.forEach((i) => {
				const change = changes[i]!;
				const outcome = byKey.get(change.key) ?? { key: change.key, outcome: "deferred" as const, reason: "stale" as const };
				settledNow.set(change.requestId, outcome.outcome === "applied");
				results[i] = { ...outcome, requestId: change.requestId } as PluginRecordChangeResult;
			});
			receipts.settle(settledNow);
		}
		return results;
	}

	return {
		/** Register an active store for a non-host kind (Flashcards). */
		provide(kind: PluginRecordKind, provider: PluginLearningRecordProvider): () => void {
			return register(kind, provider, false);
		},
		/** Resolves when all registrations and writes queued so far are done. */
		settled,
		forPlugin(pluginId: string): PluginLearningRecords {
			store(pluginId); // Validates the id early.
			return {
				version: 1,
				maxContentBytes,
				availableKinds: () => PLUGIN_RECORD_KINDS.filter((kind) => providers.has(kind)),
				whenReady(kinds, signal) {
					return new Promise<void>((resolve, reject) => {
						const check = () => {
							if (signal?.aborted) { waiters.delete(check); reject(signal.reason ?? new Error("Aborted")); return; }
							if (kinds.every((kind) => providers.has(kind))) { waiters.delete(check); resolve(); }
						};
						waiters.add(check);
						signal?.addEventListener("abort", check, { once: true });
						void settled().then(check);
					});
				},
				async read(kinds) {
					const result = new Map<PluginRecordKind, PluginRecordKindRead>();
					await settled();
					for (const kind of new Set(kinds)) {
						result.set(kind, PLUGIN_RECORD_KINDS.includes(kind) ? await readKind(kind) : { status: "unavailable", reason: "Unknown kind." });
					}
					return result;
				},
				isBusy(key) {
					const kind = kindOf(key);
					const provider = kind && providers.get(kind);
					if (!provider) return true;
					try { return provider.isBusy(key); } catch { return true; }
				},
				apply: (changes, applyOptions) => exclusive(() => applyChanges(pluginId, changes, applyOptions?.signal)),
				async receipts(ids) {
					await settled();
					return new Map(ids.map((id) => [id, store(pluginId).receipt(id)]));
				},
				forgetReceipts: (ids) => exclusive(async () => { store(pluginId).forget(ids); }),
			};
		},
	};
}

export type LearningRecordService = ReturnType<typeof createLearningRecordService>;
