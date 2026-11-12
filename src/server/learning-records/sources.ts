import type { NotesSource } from "../../core/contracts.ts";
import type { PluginLearningRecordProvider, PluginRecord, PluginRecordKey } from "../../core/plugin-learning-records.ts";
import type { GraphStore } from "../../core/ports.ts";
import { validNotesPath } from "../../../lib/notes-import-limits.ts";
import { isOriginalSourceFile, type OriginalSourceStore } from "./source-originals.ts";
import { digestRecordContent } from "./service.ts";

export interface SourceRecordProviderDeps {
	graphStore: Pick<GraphStore, "readSources" | "upsertSource" | "deleteSources">;
	originals: OriginalSourceStore;
	/** Imports and extractions write sources and their graph traces. */
	isBusy(): boolean;
	/** Place a newly arrived source like a native import of the same path. */
	place(filePath: string): void;
	changed?(): void;
}

const ORIGINAL = ":original";

function isNotesSource(value: unknown, id: string): value is NotesSource {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const source = value as Record<string, unknown>;
	if (source.id !== id || typeof source.filePath !== "string" || typeof source.importedAt !== "string") return false;
	const name = source.filePath.split("/").pop() ?? "";
	return validNotesPath(source.filePath, name) && (source.extractions === undefined || Array.isArray(source.extractions)) &&
		(source.contentFp === undefined || typeof source.contentFp === "string");
}

/**
 * `source:<id>` ↔ the imported-notes record; `source:<id>:original` ↔ `{ name, base64 }`
 * of the imported file. A missing original on this device is supplied the same way.
 */
export function createSourceRecordProvider(deps: SourceRecordProviderDeps): PluginLearningRecordProvider {
	const parse = (key: PluginRecordKey) => {
		const rest = key.startsWith("source:") ? key.slice(7) : "";
		if (rest.endsWith(ORIGINAL)) {
			const id = rest.slice(0, -ORIGINAL.length);
			return deps.originals.isId(id) ? { id, original: true } : undefined;
		}
		return rest && !rest.includes(":") ? { id: rest, original: false } : undefined;
	};
	const sources = () => new Map(deps.graphStore.readSources().map((source) => [source.id, source]));
	const currentContent = (id: string, original: boolean, all: Map<string, NotesSource>) => {
		if (original) {
			const file = deps.originals.read(id);
			return file && JSON.stringify(file);
		}
		const source = all.get(id);
		return source && JSON.stringify(source);
	};

	return {
		read() {
			const records = new Map<PluginRecordKey, PluginRecord>();
			for (const [id, source] of sources()) records.set(`source:${id}`, { content: JSON.stringify(source) });
			for (const id of deps.originals.list()) {
				const file = deps.originals.read(id);
				if (file) records.set(`source:${id}${ORIGINAL}`, { content: JSON.stringify(file) });
			}
			return { status: "available", records };
		},
		isBusy: () => deps.isBusy(),
		async apply(changes) {
			if (deps.isBusy()) return changes.map(({ key }) => ({ key, outcome: "deferred" as const, reason: "busy" as const }));
			let changed = false;
			const results = changes.map(({ key, expected, next }) => {
				const parsed = parse(key);
				if (!parsed) return { key, outcome: "rejected" as const, reason: "Unknown source record." };
				const all = sources();
				const before = currentContent(parsed.id, parsed.original, all);
				if ((before === undefined ? null : digestRecordContent(before)) !== expected) return { key, outcome: "deferred" as const, reason: "stale" as const };
				let value: unknown;
				if (next) {
					try { value = JSON.parse(next.content); } catch { value = undefined; }
					if (JSON.stringify(value) !== next.content) return { key, outcome: "rejected" as const, reason: "Source content is not canonical JSON." };
				}
				if (parsed.original) {
					if (!next) deps.originals.remove(parsed.id);
					else if (!isOriginalSourceFile(value)) return { key, outcome: "rejected" as const, reason: "Invalid original file or size limit exceeded." };
					else deps.originals.write(parsed.id, value);
				} else if (!next) {
					deps.graphStore.deleteSources(new Set([parsed.id]));
				} else {
					if (!isNotesSource(value, parsed.id)) return { key, outcome: "rejected" as const, reason: "Invalid source record." };
					// upsert keeps an existing usage log; replace exactly instead.
					if (all.has(parsed.id)) deps.graphStore.deleteSources(new Set([parsed.id]));
					deps.graphStore.upsertSource(value);
					if (!all.has(parsed.id)) deps.place(value.filePath);
				}
				changed = true;
				return { key, outcome: "applied" as const, digest: next ? digestRecordContent(next.content) : null };
			});
			if (changed) deps.changed?.();
			return results;
		},
	};
}
