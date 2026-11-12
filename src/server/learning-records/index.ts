import path from "node:path";
import { PATHS } from "../../../config.ts";
import { extractionStatuses } from "../../agent/subagents/extraction.ts";
import { CURRENT_CHAT_VERSION } from "../../core/contracts.ts";
import { emit } from "../../core/events.ts";
import { deleteIdleChatRecord, runningWorkBlocker } from "../chats.ts";
import { compactionInFlight } from "../compaction.ts";
import { sideChats } from "../side-chat.ts";
import { sourceDirectory } from "../source-organization.ts";
import { stores } from "../stores.ts";
import { createChatRecordProvider } from "./chats.ts";
import { createGraphRecordProvider } from "./graph.ts";
import { originalSources } from "./source-originals.ts";
import { createSourceRecordProvider } from "./sources.ts";
import { createLearningRecordService, type LearningRecordService } from "./service.ts";

function chatIsBusy(chatId: string): boolean {
	return runningWorkBlocker(chatId) !== null || compactionInFlight(chatId) ||
		Object.keys(sideChats.list(chatId)?.answering ?? {}).length > 0 ||
		extractionStatuses().some((run) => run.chatId === chatId);
}

interface LearningRecordsGlobal { __lhLearningRecords?: LearningRecordService }

/** One process-wide service: receipts and the write queue must not split across route bundles.
 * Flashcards keep their own plugin store and read as unavailable. */
export function learningRecordService(): LearningRecordService {
	const global = globalThis as typeof globalThis & LearningRecordsGlobal;
	return global.__lhLearningRecords ??= createLearningRecordService({
		receiptsDirectory: path.join(/* turbopackIgnore: true */ PATHS.data, "plugin-record-receipts"),
		providers: {
			chat: createChatRecordProvider({
				directory: PATHS.chats,
				currentVersion: CURRENT_CHAT_VERSION,
				isBusy: chatIsBusy,
				remove: (chatId) => deleteIdleChatRecord(chatId).ok,
				changed(chatId) {
					emit("chats-changed", {});
					emit("record-changed", { chatId });
					emit("side-chats-changed", { chatId });
				},
			}),
			graph: createGraphRecordProvider({
				graphStore: stores.graphStore,
				isBusy: () => extractionStatuses().length > 0,
			}),
			source: createSourceRecordProvider({
				graphStore: stores.graphStore,
				originals: originalSources,
				isBusy: () => extractionStatuses().length > 0,
				place: (filePath) => sourceDirectory.registerImport(filePath),
				changed: () => emit("sources-changed", {}),
			}),
		},
	});
}
