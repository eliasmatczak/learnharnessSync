import type { CoverageEntry, GraphChain, GraphNode, SessionCheckpoint } from "../../core/contracts.ts";
import { chainKey } from "../../core/graph.ts";
import type { PluginLearningRecordProvider, PluginRecord, PluginRecordKey } from "../../core/plugin-learning-records.ts";
import type { GraphStore } from "../../core/ports.ts";
import { isCheckpoint, isCoverageEntry, isGraphChain, isGraphNode } from "../../store/graph.ts";
import { digestRecordContent } from "./service.ts";

export interface GraphRecordProviderDeps {
	graphStore: Pick<GraphStore, "readNodes" | "readChains" | "readCheckpoints" | "readCoverage" | "rewriteLedgers">;
	/** Graph-wide work that rewrites ledgers (extraction, deletion). */
	isBusy(): boolean;
	/** Called after a rewrite, so open views refresh. */
	changed?(): void;
}

type Entry = GraphNode | GraphChain | SessionCheckpoint | CoverageEntry;
type LedgerName = "nodes" | "chains" | "checkpoints" | "coverage";

interface Ledger<T extends Entry> {
	type: string;
	name: LedgerName;
	read(store: GraphRecordProviderDeps["graphStore"]): T[];
	is(value: unknown): value is T;
	id(entry: T): string;
}

/** One record per id: all ledger lines with that id, in ledger order (append-only
 * ledgers fold several lines per id). Positions stay device-local layout. */
const ledgers = [
	{ type: "node", name: "nodes", read: (s) => s.readNodes(), is: isGraphNode, id: (e) => e.id } satisfies Ledger<GraphNode>,
	// Chain ids are minted per device; the premises/conclusion key identifies the argument.
	{ type: "chain", name: "chains", read: (s) => s.readChains(), is: isGraphChain, id: (e) => digestRecordContent(chainKey(e.premises, e.conclusion)) } satisfies Ledger<GraphChain>,
	{ type: "checkpoint", name: "checkpoints", read: (s) => s.readCheckpoints(), is: isCheckpoint, id: (e) => e.chatId } satisfies Ledger<SessionCheckpoint>,
	{ type: "coverage", name: "coverage", read: (s) => s.readCoverage(), is: isCoverageEntry, id: (e) => `${e.chatId}:${e.fp}` } satisfies Ledger<CoverageEntry>,
] as Ledger<Entry>[];

function group(entries: Entry[], ledger: Ledger<Entry>): Map<string, Entry[]> {
	const groups = new Map<string, Entry[]>();
	for (const entry of entries) {
		const id = ledger.id(entry);
		const list = groups.get(id);
		if (list) list.push(entry); else groups.set(id, [entry]);
	}
	return groups;
}

/** Replace the groups in place and append new ones, keeping all other lines. */
function replaceGroups(entries: Entry[], ledger: Ledger<Entry>, replacements: Map<string, Entry[]>): Entry[] {
	const done = new Set<string>();
	const next = entries.flatMap((entry) => {
		const id = ledger.id(entry);
		const replacement = replacements.get(id);
		if (!replacement) return [entry];
		if (done.has(id)) return [];
		done.add(id);
		return replacement;
	});
	for (const [id, replacement] of replacements) if (!done.has(id)) next.push(...replacement);
	return next;
}

/**
 * `graph:node:<id>`, `graph:chain:<sha256(chainKey)>`, `graph:checkpoint:<chatId>`,
 * `graph:coverage:<chatId>:<fp>`. A batch is written in one rewrite. Deleting a node
 * that a chain still references is deferred as stale until the chain is gone too.
 */
export function createGraphRecordProvider(deps: GraphRecordProviderDeps): PluginLearningRecordProvider {
	const parseKey = (key: PluginRecordKey) => {
		for (const ledger of ledgers) {
			const prefix = `graph:${ledger.type}:`;
			if (key.startsWith(prefix) && key.length > prefix.length) return { ledger, id: key.slice(prefix.length) };
		}
	};
	const readAll = () => new Map(ledgers.map((ledger) => {
		const entries = ledger.read(deps.graphStore);
		if (!entries.every((entry) => ledger.is(entry))) throw new Error(`The ${ledger.name} ledger contains an invalid entry.`);
		return [ledger, entries] as const;
	}));

	return {
		read() {
			const records = new Map<PluginRecordKey, PluginRecord>();
			for (const [ledger, entries] of readAll()) {
				for (const [id, list] of group(entries, ledger)) records.set(`graph:${ledger.type}:${id}`, { content: JSON.stringify(list) });
			}
			return { status: "available", records };
		},
		isBusy: () => deps.isBusy(),
		async apply(changes) {
			type Outcome = Awaited<ReturnType<PluginLearningRecordProvider["apply"]>>[number];
			const outcomes = new Map<PluginRecordKey, Outcome>();
			if (deps.isBusy()) return changes.map(({ key }) => ({ key, outcome: "deferred" as const, reason: "busy" as const }));
			const current = readAll();
			const groups = new Map([...current].map(([ledger, entries]) => [ledger, group(entries, ledger)] as const));
			// Candidate replacements per ledger: id → entries ([] deletes).
			const candidates = new Map<PluginRecordKey, { ledger: Ledger<Entry>; id: string; entries: Entry[] }>();
			for (const { key, expected, next } of changes) {
				const parsed = parseKey(key);
				if (!parsed) { outcomes.set(key, { key, outcome: "rejected", reason: "Unknown graph record type." }); continue; }
				const existing = groups.get(parsed.ledger)!.get(parsed.id);
				if ((existing ? digestRecordContent(JSON.stringify(existing)) : null) !== expected) {
					outcomes.set(key, { key, outcome: "deferred", reason: "stale" });
					continue;
				}
				let entries: Entry[] = [];
				if (next) {
					let value: unknown;
					try { value = JSON.parse(next.content); } catch { value = undefined; }
					if (!Array.isArray(value) || value.length === 0 || JSON.stringify(value) !== next.content ||
						!value.every((entry) => parsed.ledger.is(entry) && parsed.ledger.id(entry) === parsed.id)) {
						outcomes.set(key, { key, outcome: "rejected", reason: "Invalid graph record content." });
						continue;
					}
					entries = value as Entry[];
				}
				candidates.set(key, { ...parsed, entries });
			}

			// A node deletion waits while a chain (after this batch) still references the node.
			// Chains with absent nodes are tolerated natively (derivation drops them), so they apply.
			const nodeLedger = ledgers[0]!, chainLedger = ledgers[1]!;
			const chains = new Map(groups.get(chainLedger)!);
			for (const { ledger, id, entries } of candidates.values()) {
				if (ledger === chainLedger) { if (entries.length) chains.set(id, entries); else chains.delete(id); }
			}
			const referenced = new Set([...chains.values()].flatMap((list) => (list as GraphChain[]).flatMap((c) => [...c.premises, c.conclusion])));
			for (const [key, { ledger, id, entries }] of candidates) {
				if (ledger === nodeLedger && !entries.length && referenced.has(id)) {
					candidates.delete(key);
					outcomes.set(key, { key, outcome: "deferred", reason: "stale" });
				}
			}

			const rewrite: Partial<Record<LedgerName, Entry[]>> = {};
			for (const [ledger, entries] of current) {
				const replacements = new Map([...candidates.values()].filter((c) => c.ledger === ledger).map((c) => [c.id, c.entries]));
				if (replacements.size) rewrite[ledger.name] = replaceGroups(entries, ledger, replacements);
			}
			if (Object.keys(rewrite).length) {
				deps.graphStore.rewriteLedgers(rewrite as Parameters<GraphStore["rewriteLedgers"]>[0]);
				deps.changed?.();
			}
			for (const [key, { entries }] of candidates) {
				outcomes.set(key, { key, outcome: "applied", digest: entries.length ? digestRecordContent(JSON.stringify(entries)) : null });
			}
			return changes.map(({ key }) => outcomes.get(key)!);
		},
	};
}
