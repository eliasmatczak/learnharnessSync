import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { CoverageEntry, GraphChain, GraphNode, NotesSource, SessionCheckpoint } from "../src/core/contracts.ts";
import type { PluginLearningRecordProvider, PluginRecord, PluginRecordKey } from "../src/core/plugin-learning-records.ts";
import { createChatRecordProvider } from "../src/server/learning-records/chats.ts";
import { createGraphRecordProvider } from "../src/server/learning-records/graph.ts";
import { createReceiptStore } from "../src/server/learning-records/receipts.ts";
import { createOriginalSourceStore } from "../src/server/learning-records/source-originals.ts";
import { createSourceRecordProvider } from "../src/server/learning-records/sources.ts";
import { createLearningRecordService, digestRecordContent } from "../src/server/learning-records/service.ts";

const PLUGIN = "sync-plugin";

function temp() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "lh-records-"));
}

function chatContent(id: string, title: string, editedAt = "2026-11-12T10:00:00.000Z") {
	return JSON.stringify({ id, title, createdAt: "2026-11-12T09:00:00.000Z", updatedAt: editedAt, syncEditedAt: editedAt,
		messages: [], sideChats: [{ id: "side", messages: [] }], imageSnapshots: { img: { data: "AAAA" } }, version: 1 });
}

function chatFixture() {
	const root = temp();
	const directory = path.join(root, "chats");
	const busy = new Set<string>();
	const changed: string[] = [];
	const provider = createChatRecordProvider({
		directory, currentVersion: 1,
		isBusy: (id) => busy.has(id),
		remove: (id) => { fs.unlinkSync(path.join(directory, `${id}.json`)); return true; },
		changed: (id) => { changed.push(id); },
	});
	const service = createLearningRecordService({ providers: { chat: provider }, receiptsDirectory: path.join(root, "receipts") });
	return { root, directory, busy, changed, provider, service, records: service.forPlugin(PLUGIN) };
}

function change(key: PluginRecordKey, expected: string | null, next: PluginRecord | null) {
	return { key, expected, next, requestId: randomUUID() };
}

test("kinds without a provider read as unavailable, never as empty", async () => {
	const { records, service } = chatFixture();
	await service.settled();
	assert.deepEqual(records.availableKinds(), ["chat"]);
	const result = await records.read(["chat", "flashcard"]);
	assert.equal(result.get("chat")?.status, "available");
	assert.equal(result.get("flashcard")?.status, "unavailable");
	const [outcome] = await records.apply([change("flashcard:deck:a", null, { content: "{}" })]);
	assert.deepEqual([outcome?.outcome, outcome?.outcome === "deferred" && outcome.reason], ["deferred", "unavailable"]);
});

test("whenReady waits for a provided kind and rejects on abort", async () => {
	const { records, service } = chatFixture();
	const aborted = new AbortController();
	const waiting = records.whenReady(["chat", "flashcard"], aborted.signal);
	aborted.abort();
	await assert.rejects(waiting);
	const ready = records.whenReady(["chat", "flashcard"]);
	const provider: PluginLearningRecordProvider = { read: () => ({ status: "available", records: new Map() }), isBusy: () => false, apply: async () => [] };
	const unregister = service.provide("flashcard", provider);
	await ready;
	assert.throws(() => service.provide("flashcard", provider), /already provided/);
	assert.throws(() => service.provide("chat", provider), /host provides/);
	unregister();
	assert.deepEqual(records.availableKinds(), ["chat"]);
});

test("chats are written conditionally and deferred while busy or stale", async () => {
	const { directory, busy, changed, records } = chatFixture();
	const first = chatContent("a1", "First");
	const [created] = await records.apply([change("chat:a1", null, { content: first, editedAt: "2026-11-12T10:00:00.000Z" })]);
	assert.equal(created?.outcome, "applied");
	assert.deepEqual(changed, ["a1"]);
	assert.match(fs.readFileSync(path.join(directory, "a1.json"), "utf8"), /^\{\n\t"id"/);

	const read = (await records.read(["chat"])).get("chat");
	assert.equal(read?.status === "available" && read.records.get("chat:a1")?.content, first);
	assert.equal(read?.status === "available" && read.records.get("chat:a1")?.editedAt, "2026-11-12T10:00:00.000Z");

	const second = chatContent("a1", "Second", "2026-11-12T11:00:00.000Z");
	const [stale] = await records.apply([change("chat:a1", null, { content: second })]);
	assert.deepEqual([stale?.outcome, stale?.outcome === "deferred" && stale.reason], ["deferred", "stale"]);
	busy.add("a1");
	const [blocked] = await records.apply([change("chat:a1", digestRecordContent(first), { content: second })]);
	assert.deepEqual([blocked?.outcome, blocked?.outcome === "deferred" && blocked.reason], ["deferred", "busy"]);
	busy.clear();
	const [updated] = await records.apply([change("chat:a1", digestRecordContent(first), { content: second })]);
	assert.equal(updated?.outcome === "applied" && updated.digest, digestRecordContent(second));
	const [removed] = await records.apply([change("chat:a1", digestRecordContent(second), null)]);
	assert.equal(removed?.outcome, "applied");
	assert.equal(fs.existsSync(path.join(directory, "a1.json")), false);
});

test("invalid, mismatched or oversized chats are rejected without writing", async () => {
	const { directory, records } = chatFixture();
	const pretty = JSON.stringify(JSON.parse(chatContent("a1", "x")), null, 2);
	const results = await records.apply([
		change("chat:a1", null, { content: pretty }),
		change("chat:a2", null, { content: chatContent("other", "x") }),
		change("chat:a3", null, { content: chatContent("a3", "x"), editedAt: "2020-01-01T00:00:00.000Z" }),
		change("chat:a4", null, { content: chatContent("a4", "x").replace('"version":1', '"version":99') }),
		{ ...change("chat:a5", null, { content: "x".repeat(33 * 1024 * 1024) }) },
		{ key: "chat:a6" as PluginRecordKey, expected: null, next: null, requestId: "not-a-uuid" },
	]);
	assert.deepEqual(results.map((r) => r.outcome), ["rejected", "rejected", "rejected", "rejected", "rejected", "rejected"]);
	assert.equal(fs.existsSync(directory), false);
});

test("receipts stay correct across later edits and are forgotten on request", async () => {
	const { records } = chatFixture();
	const request = change("chat:a1", null, { content: chatContent("a1", "x") });
	await records.apply([request]);
	await records.apply([change("chat:a1", digestRecordContent(request.next!.content), { content: chatContent("a1", "edited") })]);
	assert.equal((await records.receipts([request.requestId, randomUUID()])).get(request.requestId), "applied");
	const [reused] = await records.apply([{ ...request, expected: null }]);
	assert.equal(reused?.outcome, "rejected");
	await records.forgetReceipts([request.requestId]);
	assert.equal((await records.receipts([request.requestId])).get(request.requestId), "unknown");
});

test("a write interrupted by a crash is settled from the current record before use", async () => {
	const root = temp();
	const directory = path.join(root, "chats"), receiptsDirectory = path.join(root, "receipts");
	const landed = randomUUID(), lost = randomUUID();
	const content = chatContent("a1", "landed");
	// The previous process announced two writes; only one reached the disk.
	createReceiptStore(receiptsDirectory, PLUGIN).announce([
		{ requestId: landed, key: "chat:a1", target: digestRecordContent(content) },
		{ requestId: lost, key: "chat:a2", target: digestRecordContent(chatContent("a2", "lost")) },
	]);
	fs.mkdirSync(directory, { recursive: true });
	fs.writeFileSync(path.join(directory, "a1.json"), JSON.stringify(JSON.parse(content), null, "\t"));
	const service = createLearningRecordService({ receiptsDirectory, providers: {
		chat: createChatRecordProvider({ directory, currentVersion: 1, isBusy: () => false, remove: () => true, changed() {} }),
	} });
	const receipts = await service.forPlugin(PLUGIN).receipts([landed, lost]);
	assert.equal(receipts.get(landed), "applied");
	assert.equal(receipts.get(lost), "not-applied");
});

test("a provider failure mid-batch reports what actually landed", async () => {
	const root = temp();
	const stored = new Map<PluginRecordKey, PluginRecord>();
	const provider: PluginLearningRecordProvider = {
		read: () => ({ status: "available", records: new Map(stored) }),
		isBusy: () => false,
		async apply(changes) {
			stored.set(changes[0]!.key, changes[0]!.next!);
			throw new Error("disk full");
		},
	};
	const service = createLearningRecordService({ providers: {}, receiptsDirectory: path.join(root, "receipts") });
	service.provide("flashcard", provider);
	const results = await service.forPlugin(PLUGIN).apply([
		change("flashcard:deck:a", null, { content: "a" }),
		change("flashcard:deck:b", null, { content: "b" }),
	]);
	assert.deepEqual(results.map((r) => r.outcome), ["applied", "deferred"]);
});

function graphFixture() {
	const ledgers = { nodes: [] as GraphNode[], chains: [] as GraphChain[], checkpoints: [] as SessionCheckpoint[], coverage: [] as CoverageEntry[] };
	let busy = false, rewrites = 0;
	const provider = createGraphRecordProvider({
		graphStore: {
			readNodes: () => structuredClone(ledgers.nodes), readChains: () => structuredClone(ledgers.chains),
			readCheckpoints: () => structuredClone(ledgers.checkpoints), readCoverage: () => structuredClone(ledgers.coverage),
			rewriteLedgers(next) { rewrites++; Object.assign(ledgers, structuredClone(next)); },
		},
		isBusy: () => busy,
	});
	return { ledgers, provider, setBusy: (value: boolean) => { busy = value; }, rewrites: () => rewrites };
}

const node = (id: string): GraphNode => ({ id, name: id, statement: `${id} holds`, aliases: [], provenance: [], createdAt: "2026-11-12T10:00:00.000Z" } as unknown as GraphNode);
const chain = (premise: string, conclusion: string): GraphChain => ({ id: `arg_${premise}`, premises: [premise], conclusion, provenance: [], createdAt: "2026-11-12T10:00:00.000Z" });

test("graph records group ledger lines per id and apply a batch in one rewrite", async () => {
	const { ledgers, provider, rewrites } = graphFixture();
	ledgers.nodes.push(node("n_a"));
	const read = await provider.read();
	assert.equal(read.status === "available" && read.records.get("graph:node:n_a")?.content, JSON.stringify([node("n_a")]));

	const linked = chain("n_a", "n_b");
	const results = await provider.apply([
		{ key: "graph:node:n_b", expected: null, next: { content: JSON.stringify([node("n_b")]) } },
		{ key: `graph:chain:${digestRecordContent("n_a>n_b")}`, expected: null, next: { content: JSON.stringify([linked]) } },
	]);
	assert.deepEqual(results.map((r) => r.outcome), ["applied", "applied"]);
	assert.equal(rewrites(), 1);
	assert.deepEqual(ledgers.nodes.map((n) => n.id), ["n_a", "n_b"]);
	assert.equal(ledgers.chains.length, 1);
});

test("a node a chain still references is not deleted, and busy graphs defer", async () => {
	const { ledgers, provider, setBusy } = graphFixture();
	ledgers.nodes.push(node("n_a"), node("n_b"));
	ledgers.chains.push(chain("n_a", "n_b"));
	const nodeDigest = digestRecordContent(JSON.stringify([node("n_b")]));
	const chainRecord = `graph:chain:${digestRecordContent("n_a>n_b")}` as PluginRecordKey;
	const [kept] = await provider.apply([{ key: "graph:node:n_b", expected: nodeDigest, next: null }]);
	assert.deepEqual([kept?.outcome, kept?.outcome === "deferred" && kept.reason], ["deferred", "stale"]);
	const together = await provider.apply([
		{ key: "graph:node:n_b", expected: nodeDigest, next: null },
		{ key: chainRecord, expected: digestRecordContent(JSON.stringify([chain("n_a", "n_b")])), next: null },
	]);
	assert.deepEqual(together.map((r) => r.outcome), ["applied", "applied"]);
	assert.deepEqual(ledgers.nodes.map((n) => n.id), ["n_a"]);
	setBusy(true);
	const [waiting] = await provider.apply([{ key: "graph:node:n_a", expected: null, next: null }]);
	assert.deepEqual([waiting?.outcome, waiting?.outcome === "deferred" && waiting.reason], ["deferred", "busy"]);
});

function sourceFixture() {
	const root = temp();
	const originals = createOriginalSourceStore(path.join(root, "originals"));
	const sources = new Map<string, NotesSource>();
	const placed: string[] = [];
	let busy = false;
	const provider = createSourceRecordProvider({
		graphStore: {
			readSources: () => [...sources.values()].map((s) => structuredClone(s)),
			upsertSource(source) { const prev = sources.get(source.id); sources.set(source.id, prev ? { ...source, extractions: prev.extractions } : structuredClone(source)); },
			deleteSources(ids) { let n = 0; for (const id of ids) if (sources.delete(id)) n++; return n; },
		},
		originals, isBusy: () => busy, place: (filePath) => { placed.push(filePath); },
	});
	return { sources, originals, placed, provider, setBusy: (value: boolean) => { busy = value; } };
}

test("sources and their original files travel as separate records", async () => {
	const { sources, originals, placed, provider } = sourceFixture();
	const source: NotesSource = { id: "src_0123456789ab", filePath: "Kurs/skript.pdf", importedAt: "2026-11-12T10:00:00.000Z", extractions: [] };
	const original = { name: "skript.pdf", base64: Buffer.from("%PDF-1.7 test").toString("base64") };
	const results = await provider.apply([
		{ key: "source:src_0123456789ab", expected: null, next: { content: JSON.stringify(source) } },
		{ key: "source:src_0123456789ab:original", expected: null, next: { content: JSON.stringify(original) } },
	]);
	assert.deepEqual(results.map((r) => r.outcome), ["applied", "applied"]);
	assert.deepEqual(placed, ["Kurs/skript.pdf"]);
	assert.deepEqual(originals.read("src_0123456789ab"), original);
	const read = await provider.read();
	assert.equal(read.status === "available" && read.records.size, 2);

	// Replacing keeps exactly the incoming record, including an emptied usage log.
	sources.set(source.id, { ...source, extractions: [{ startedAt: "x" } as never] });
	const before = digestRecordContent(JSON.stringify(sources.get(source.id)));
	const [replaced] = await provider.apply([{ key: "source:src_0123456789ab", expected: before, next: { content: JSON.stringify(source) } }]);
	assert.equal(replaced?.outcome, "applied");
	assert.deepEqual(sources.get(source.id), source);
});

test("invalid originals are rejected and a busy import defers source writes", async () => {
	const { provider, setBusy } = sourceFixture();
	const [bad] = await provider.apply([{ key: "source:src_0123456789ab:original", expected: null, next: { content: JSON.stringify({ name: "../x", base64: "AA==" }) } }]);
	assert.equal(bad?.outcome, "rejected");
	const [legacy] = await provider.apply([{ key: "source:legacy:original", expected: null, next: { content: "{}" } }]);
	assert.equal(legacy?.outcome, "rejected");
	setBusy(true);
	const [waiting] = await provider.apply([{ key: "source:src_0123456789ab", expected: null, next: null }]);
	assert.deepEqual([waiting?.outcome, waiting?.outcome === "deferred" && waiting.reason], ["deferred", "busy"]);
});
