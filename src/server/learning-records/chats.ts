import fs from "node:fs";
import path from "node:path";
import type { PluginLearningRecordProvider, PluginRecord, PluginRecordKey } from "../../core/plugin-learning-records.ts";
import { writeFileAtomicSync } from "../../store/atomic-write.ts";
import { digestRecordContent } from "./service.ts";

const CHAT_ID = /^[A-Za-z0-9_-]{1,100}$/;

export interface ChatRecordProviderDeps {
	/** The chat directory (PATHS.chats). */
	directory: string;
	/** Newest chat schema this build understands. */
	currentVersion: number;
	/** Running turn, side answer, compaction, extraction or job for this chat. */
	isBusy(chatId: string): boolean;
	/** Native deletion of an idle chat; false when it is busy after all. */
	remove(chatId: string): boolean;
	/** Native events after a write, so open views refresh. */
	changed(chatId: string): void;
}

/**
 * `chat:<id>` ↔ one complete chat file, including side questions and image
 * snapshots. Content is the compact JSON of the file; the file keeps tab
 * indentation. `editedAt` is `syncEditedAt` (every persisted edit), else `updatedAt`.
 */
export function createChatRecordProvider(deps: ChatRecordProviderDeps): PluginLearningRecordProvider {
	const idOf = (key: PluginRecordKey): string | undefined => {
		const id = key.startsWith("chat:") ? key.slice(5) : "";
		return CHAT_ID.test(id) ? id : undefined;
	};
	const file = (id: string) => path.join(/* turbopackIgnore: true */ deps.directory, `${id}.json`);

	/** Validated record, or a reason. Never coerces: content must be canonical. */
	function parse(id: string, text: string, canonical: boolean): PluginRecord | string {
		let value: unknown;
		try { value = JSON.parse(text); } catch { return "Chat content is not JSON."; }
		if (typeof value !== "object" || value === null || Array.isArray(value)) return "Chat content is not an object.";
		const chat = value as Record<string, unknown>;
		if (chat.id !== id) return "Chat id does not match its key.";
		if (typeof chat.title !== "string" || !Array.isArray(chat.messages) || typeof chat.updatedAt !== "string" || typeof chat.createdAt !== "string") {
			return "Chat content has an invalid format.";
		}
		if (chat.version !== undefined && (!Number.isInteger(chat.version) || (chat.version as number) < 1)) return "Chat has an invalid version.";
		if (typeof chat.version === "number" && chat.version > deps.currentVersion) return "Chat was saved by a newer LearnHarness version.";
		const content = JSON.stringify(value);
		if (canonical && content !== text) return "Chat content is not in canonical form.";
		return { content, editedAt: typeof chat.syncEditedAt === "string" ? chat.syncEditedAt : chat.updatedAt };
	}

	function current(id: string): PluginRecord | undefined {
		let text: string;
		try {
			const info = fs.lstatSync(file(id));
			if (!info.isFile()) throw new Error(`Chat ${id} is not a regular file.`);
			text = fs.readFileSync(/* turbopackIgnore: true */ file(id), "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		const record = parse(id, text, false);
		if (typeof record === "string") throw new Error(`Chat ${id}: ${record}`);
		return record;
	}

	return {
		read() {
			const records = new Map<PluginRecordKey, PluginRecord>();
			let names: string[];
			try { names = fs.readdirSync(/* turbopackIgnore: true */ deps.directory); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "available", records };
				throw error;
			}
			for (const name of names) {
				if (!name.endsWith(".json") || !CHAT_ID.test(name.slice(0, -5))) continue;
				const id = name.slice(0, -5);
				// One unreadable chat makes the kind unavailable rather than silently missing.
				const record = current(id);
				if (record) records.set(`chat:${id}`, record);
			}
			return { status: "available", records };
		},
		isBusy(key) {
			const id = idOf(key);
			return !id || deps.isBusy(id);
		},
		async apply(changes) {
			return changes.map(({ key, expected, next }) => {
				const id = idOf(key);
				if (!id) return { key, outcome: "rejected" as const, reason: "Invalid chat id." };
				if (deps.isBusy(id)) return { key, outcome: "deferred" as const, reason: "busy" as const };
				const before = current(id);
				if ((before ? digestRecordContent(before.content) : null) !== expected) return { key, outcome: "deferred" as const, reason: "stale" as const };
				if (!next) {
					if (before && !deps.remove(id)) return { key, outcome: "deferred" as const, reason: "busy" as const };
					return { key, outcome: "applied" as const, digest: null };
				}
				const record = parse(id, next.content, true);
				if (typeof record === "string") return { key, outcome: "rejected" as const, reason: record };
				if (next.editedAt !== undefined && next.editedAt !== record.editedAt) return { key, outcome: "rejected" as const, reason: "editedAt does not match the chat content." };
				fs.mkdirSync(deps.directory, { recursive: true });
				writeFileAtomicSync(file(id), JSON.stringify(JSON.parse(next.content), null, "\t"), { allowInPlaceFallback: true });
				deps.changed(id);
				return { key, outcome: "applied" as const, digest: digestRecordContent(next.content) };
			});
		},
	};
}
