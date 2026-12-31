// What version 1 of `found` stored before model rows recorded `supportsThinkingOff`: every existing row stays readable,
// and rows written by version 2 keep `supportsThinkingOff` (`false` and `true`) across restarts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	arr,
	bool,
	BACKGROUND_CONTEXT as context,
	createHost,
	defineFacet,
	EpochMs,
	epochOf,
	type Facet,
	type Host,
	map,
	method,
	obj,
	oneOf,
	openStore,
	opt,
	type PiRoamPrincipal,
	Server,
	type Static,
	sqliteBackend,
	str,
} from "@earendil-works/pi-roam/v1";
import { openNodeSqliteDatabase } from "@earendil-works/pi-roam/v1/server";
import { CliStatus } from "../contract.ts";
import { claudePlugin } from "../plugin.ts";
import { Found } from "../server.ts";

const DiscoveredV1 = obj({
	value: str(),
	resolvedModel: opt(str()),
	displayName: str(),
	description: str(),
	supportsEffort: opt(bool()),
	supportedEffortLevels: opt(arr(oneOf("low", "medium", "high", "xhigh", "max"))),
	supportsAdaptiveThinking: opt(bool()),
});

const FoundV1 = claudePlugin.document("found", {
	version: 1,
	schema: obj({
		status: CliStatus,
		models: arr(DiscoveredV1),
		at: EpochMs,
		env: map(str()),
	}),
	initial: () => ({
		status: { state: "checking" as const, plan: "", variables: [] },
		models: [],
		at: epochOf(0),
		env: {},
	}),
	persist: true,
	checkpointWhen: () => true,
});

const Stored = obj({
	status: CliStatus,
	models: arr(
		obj({
			value: str(),
			resolvedModel: opt(str()),
			displayName: str(),
			description: str(),
			supportsEffort: opt(bool()),
			supportedEffortLevels: opt(arr(oneOf("low", "medium", "high", "xhigh", "max"))),
			supportsAdaptiveThinking: opt(bool()),
			supportsThinkingOff: opt(bool()),
		}),
	),
	at: EpochMs,
	env: map(str()),
});

/** Same local owner name as `Cli` in `server.ts`, so the stored document is identical. */
const Store = claudePlugin.local("cli", {
	version: 2,
	params: {},
	members: {
		fillV1: method(obj({})),
		writeV2: method(obj({})),
		read: method(obj({}), Stored),
	},
});

const v1Models: Static<typeof DiscoveredV1>[] = [
	{
		value: "default",
		resolvedModel: "claude-opus-5-6",
		displayName: "Default",
		description: "Opus 5.6",
		supportsEffort: true,
		supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
		supportsAdaptiveThinking: true,
	},
];

it("migrates found from version 1 to version 2 and preserves supportsThinkingOff false and true", async () => {
	const folder = mkdtempSync(join(tmpdir(), "ultimate-claude-code-migration-"));
	const path = join(folder, "store.db");
	const v1 = defineFacet((host) =>
		host.serve(Store, (_params, self) => {
			const found = self.document(FoundV1);
			return {
				fillV1: (_args, ctx) =>
					self.tx(async (tx) => {
						const draft = await tx.draft(found);
						draft.status = { state: "ready", plan: "max", variables: [] };
						draft.models = v1Models;
						draft.at = epochOf(1_700_000_000_000);
						draft.env = { PATH: "/usr/bin" };
						return null;
					}, ctx),
				writeV2: () => Promise.reject(new Error("not in version 1")),
				read: () => Promise.reject(new Error("not in version 1")),
			};
		}),
	);
	const v2 = defineFacet((host) =>
		host.serve(Store, (_params, self) => {
			const found = self.document(Found);
			return {
				fillV1: () => Promise.reject(new Error("not in version 2")),
				writeV2: (_args, ctx) =>
					self.tx(async (tx) => {
						const draft = await tx.draft(found);
						draft.models = [
							{ ...v1Models[0]!, supportsThinkingOff: false },
							{
								value: "sonnet-legacy",
								resolvedModel: "claude-sonnet-4-6",
								displayName: "Sonnet 4.6",
								description: "Sonnet 4.6",
								supportsThinkingOff: true,
							},
						];
						return null;
					}, ctx),
				read: (_args, ctx) =>
					self.tx(async (tx) => JSON.parse(JSON.stringify(await tx.draft(found))) as Static<typeof Stored>, ctx),
			};
		}),
	);

	try {
		await on(path, v1, async (host) => void (await (await host.get(Store, {}, context)).fillV1({}, context)));
		await on(path, v2, async (host) => {
			const store = await host.get(Store, {}, context);
			const migrated = await store.read({}, context);
			assert.equal(migrated.status.state, "ready");
			assert.equal(migrated.models.length, 1);
			assert.equal(migrated.models[0]?.value, "default");
			assert.equal(migrated.models[0]?.supportsThinkingOff, undefined);
			assert.deepEqual(migrated.env, { PATH: "/usr/bin" });
			await store.writeV2({}, context);
		});
		await on(path, v2, async (host) => {
			const reopened = await (await host.get(Store, {}, context)).read({}, context);
			assert.equal(reopened.models.length, 2);
			assert.equal(reopened.models[0]?.supportsThinkingOff, false);
			assert.equal(reopened.models[1]?.supportsThinkingOff, true);
		});
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});

/** Runs `work` on a host with `facet` over the store file at `path`. */
async function on(path: string, facet: Facet<PiRoamPrincipal>, work: (host: Host<PiRoamPrincipal>) => Promise<void>) {
	const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(path)), context);
	const host = createHost<PiRoamPrincipal>({
		address: Server(),
		principal: { kind: "server" },
		store,
		onError: (error) => assert.fail(error.kind),
	});
	try {
		await host.load([{ name: claudePlugin.name, facet }], context);
		await work(host);
	} finally {
		await host.close(context);
		await store.close(context);
	}
}
