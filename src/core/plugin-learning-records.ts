/**
 * Version 1 of controlled learning-record access and the desktop lifecycle.
 *
 * Both capabilities are opt-in: a plugin declares them in `manifest.capabilities`
 * and the host only adds `learningRecords` / `lifecycle` to the backend context
 * when it supports the declared version on the current platform. A missing field
 * means "not available here", never "no data". See
 * docs/plugin-learning-records-contract.md for semantics and key formats.
 */

export const PLUGIN_LEARNING_RECORDS_VERSION = 1;

/** Capabilities a manifest may request. Unknown names make the manifest invalid. */
export type PluginCapability =
	/** Read, conditionally write and delete native learning records. */
	| "learning-records"
	/** Provide records of one kind from a plugin-owned active store (core plugins only). */
	| "learning-records:provide"
	/** Run bounded work before the desktop app closes regularly. */
	| "desktop-lifecycle";

/** Record kinds of version 1. A provider owns all keys below its kind. */
export type PluginRecordKind = "chat" | "graph" | "source" | "flashcard";

export const PLUGIN_RECORD_KINDS: readonly PluginRecordKind[] = ["chat", "graph", "source", "flashcard"];

/**
 * Stable record key `<kind>:<id>`. The id is provider-defined, 1–500 characters
 * without control characters, and identical on every device for the same record.
 */
export type PluginRecordKey = `${PluginRecordKind}:${string}`;

/** Serialized record. `content` is the provider's canonical UTF-8 serialization;
 * consumers treat it as opaque and must store/transfer it byte-exactly. Binary
 * payloads (original source files) are embedded by the provider, e.g. as base64. */
export interface PluginRecord {
	content: string;
	/** ISO timestamp of the last persisted edit on the originating device, when tracked. */
	editedAt?: string;
}

/** Lowercase hex SHA-256 of `PluginRecord.content` (UTF-8). */
export type PluginRecordDigest = string;

export type PluginRecordKindRead =
	| { status: "available"; records: ReadonlyMap<PluginRecordKey, PluginRecord> }
	/** Provider missing, disabled, not ready or failing. Its records are unknown,
	 * never absent: consumers must not derive deletions from this result. */
	| { status: "unavailable"; reason: string };

export interface PluginRecordChange {
	key: PluginRecordKey;
	/** Digest the consumer last saw; `null` means it expects no record. The host
	 * compares immediately before writing and defers on mismatch. */
	expected: PluginRecordDigest | null;
	/** Replacement record, or `null` to delete. */
	next: PluginRecord | null;
	/** Consumer-chosen UUID. The host keeps a durable receipt for it (see receipts). */
	requestId: string;
}

export type PluginRecordChangeResult =
	| { key: PluginRecordKey; requestId: string; outcome: "applied"; digest: PluginRecordDigest | null }
	/** Not written; may succeed later. Retry with fresh reads. */
	| { key: PluginRecordKey; requestId: string; outcome: "deferred"; reason: "busy" | "stale" | "unavailable" }
	/** Not written and will not succeed unchanged (invalid content, size limit, unknown key). */
	| { key: PluginRecordKey; requestId: string; outcome: "rejected"; reason: string };

export type PluginRecordReceipt = "applied" | "not-applied" | "unknown";

export interface PluginRecordApplyOptions {
	/** Abort stops changes that have not started writing; their result is "deferred"/"unavailable". */
	signal?: AbortSignal;
}

export interface PluginLearningRecords {
	readonly version: 1;
	/** Kinds whose provider is registered and ready right now. */
	availableKinds(): PluginRecordKind[];
	/** Resolves once the host and the given providers are ready, or rejects on signal abort. */
	whenReady(kinds: readonly PluginRecordKind[], signal?: AbortSignal): Promise<void>;
	/** Fresh read of complete kinds. Each kind is a consistent snapshot of itself. */
	read(kinds: readonly PluginRecordKind[]): Promise<ReadonlyMap<PluginRecordKind, PluginRecordKindRead>>;
	/** Whether the record is being edited (running turn, side question, compaction,
	 * extraction, open review…). A hint only: `apply` checks again. */
	isBusy(key: PluginRecordKey): boolean;
	/** Conditional writes. Each change succeeds or fails on its own unless the
	 * provider documents a dependency group. After applying, the host emits the
	 * usual app events so open views refresh. Never throws for per-record failures. */
	apply(changes: readonly PluginRecordChange[], options?: PluginRecordApplyOptions): Promise<PluginRecordChangeResult[]>;
	/** Durable outcome of earlier requests of this plugin, also across crashes and
	 * later user edits or deletions of the same record. "unknown": never seen or forgotten. */
	receipts(requestIds: readonly string[]): Promise<ReadonlyMap<string, PluginRecordReceipt>>;
	/** Drop receipts the plugin has recorded itself. Unacknowledged receipts are kept. */
	forgetReceipts(requestIds: readonly string[]): Promise<void>;
	/** Bytes `PluginRecord.content` may have per kind; larger changes are rejected. */
	readonly maxContentBytes: Readonly<Record<PluginRecordKind, number>>;
}

/** Implemented by a plugin that owns the active store of a kind (Flashcards).
 * The host routes reads/writes of that kind here and keeps receipts itself. */
export interface PluginLearningRecordProvider {
	read(): PluginRecordKindRead | Promise<PluginRecordKindRead>;
	isBusy(key: PluginRecordKey): boolean;
	/** Compare `expected` and busy state inside the store's own write step, then write. */
	apply(changes: readonly Omit<PluginRecordChange, "requestId">[]): Promise<Array<
		| { key: PluginRecordKey; outcome: "applied"; digest: PluginRecordDigest | null }
		| { key: PluginRecordKey; outcome: "deferred"; reason: "busy" | "stale" }
		| { key: PluginRecordKey; outcome: "rejected"; reason: string }
	>>;
}

export interface PluginLearningRecordProviders {
	readonly version: 1;
	/** Register the active store for a kind. Throws when the kind is host-owned or
	 * already provided. Unregister (or deactivation) makes the kind unavailable. */
	provide(kind: PluginRecordKind, provider: PluginLearningRecordProvider): () => void;
}

export interface PluginDesktopLifecycle {
	readonly version: 1;
	readonly platform: "win32" | "linux" | "darwin";
	/**
	 * Run `handler` when the desktop app closes regularly, before the local server
	 * stops. All handlers share one host deadline of 30 seconds; on expiry the host
	 * aborts `signal` and continues closing. Not called on crashes or forced exits.
	 */
	beforeClose(handler: (signal: AbortSignal) => Promise<void>): () => void;
}
