import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { PATHS } from "../../../config.ts";
import { MAX_IMPORT_BYTES, validNotesPath } from "../../../lib/notes-import-limits.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "../../store/atomic-write.ts";
import { browserOnlyMode } from "../desktop-access.ts";

const SOURCE_ID = /^src_[a-f\d]{12}$/;

/** The imported file itself, kept next to the extracted graph so it can be opened elsewhere. */
export interface OriginalSourceFile {
	name: string;
	base64: string;
}

export function isOriginalSourceFile(value: unknown): value is OriginalSourceFile {
	if (typeof value !== "object" || value === null || !("name" in value) || typeof value.name !== "string" ||
		!("base64" in value) || typeof value.base64 !== "string" || !validNotesPath(value.name, value.name) ||
		value.name.includes("/") || value.base64.length > Math.ceil(MAX_IMPORT_BYTES / 3) * 4) return false;
	const bytes = Buffer.from(value.base64, "base64");
	return bytes.length <= MAX_IMPORT_BYTES && bytes.toString("base64") === value.base64;
}

export function sourceIdOf(filePath: string): string {
	return `src_${createHash("sha256").update(filePath).digest("hex").slice(0, 12)}`;
}

/** `<directory>/<sourceId>.json` holding `{ name, base64 }`, written atomically and owner-only. */
export function createOriginalSourceStore(directory: string) {
	function folder(): boolean {
		const stats = fs.lstatSync(directory, { throwIfNoEntry: false });
		if (stats && !stats.isDirectory()) throw new Error("Original source storage is not a regular directory.");
		return stats !== undefined;
	}
	function file(id: string): string {
		if (!SOURCE_ID.test(id)) throw new Error("Invalid notes source ID.");
		folder();
		return path.join(/* turbopackIgnore: true */ directory, `${id}.json`);
	}
	return {
		isId: (id: string) => SOURCE_ID.test(id),
		list(): string[] {
			if (!folder()) return [];
			return fs.readdirSync(/* turbopackIgnore: true */ directory)
				.filter((name) => name.endsWith(".json") && SOURCE_ID.test(name.slice(0, -5)))
				.map((name) => name.slice(0, -5));
		},
		read(id: string): OriginalSourceFile | undefined {
			const target = file(id);
			const stats = fs.lstatSync(target, { throwIfNoEntry: false });
			if (!stats) return;
			if (!stats.isFile()) throw new Error("Original source storage is not a regular file.");
			const value: unknown = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ target, "utf8"));
			if (!isOriginalSourceFile(value)) throw new Error("Stored original source file is invalid.");
			return { name: value.name, base64: value.base64 };
		},
		write(id: string, original: OriginalSourceFile): void {
			if (!isOriginalSourceFile(original)) throw new Error("Invalid original source file.");
			const target = file(id);
			fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
			writeFileAtomicSync(target, JSON.stringify({ name: original.name, base64: original.base64 }), { mode: 0o600 });
		},
		remove(id: string): void {
			if (!SOURCE_ID.test(id)) return; // Legacy source IDs cannot own an original file.
			const target = file(id);
			try { fs.unlinkSync(target); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
			removeLeftoverTemps(target);
		},
	};
}

export type OriginalSourceStore = ReturnType<typeof createOriginalSourceStore>;

export const originalSources = createOriginalSourceStore(path.join(/* turbopackIgnore: true */ PATHS.data, "source-originals"));

export function removeOriginalSource(id: string): void {
	originalSources.remove(id);
}

/** Capture the validated import itself on the desktop. A relative source label is never used as a local file path. */
export function saveImportedOriginal(filePath: string, name: string, bytes: Uint8Array): void {
	if (browserOnlyMode()) return;
	originalSources.write(sourceIdOf(filePath), { name, base64: Buffer.from(bytes).toString("base64") });
}
