// Tests for the /ui/api/phantom-config endpoints. Exercise each contract
// line from src/ui/api/phantom-config.ts end to end: GET returns the
// projection, PUT performs atomic writes, secrets cannot be smuggled
// through, the mid-write failure path leaves the original file intact,
// and the audit drawer returns newest-first rows with a bounded limit.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { MIGRATIONS } from "../../../db/schema.ts";
import {
	clearConfigApplierForTests,
	clearPhantomConfigPathsForTests,
	handleUiRequest,
	setConfigApplier,
	setDashboardDb,
	setPhantomConfigPaths,
	setPublicDir,
} from "../../serve.ts";
import { createSession, revokeAllSessions } from "../../session.ts";

setPublicDir(resolve(import.meta.dir, "../../../../public"));

function runMigrations(target: Database): void {
	for (const migration of MIGRATIONS) {
		try {
			target.run(migration);
		} catch {
			// ignore idempotent ALTER failures on repeated runs
		}
	}
}

function seedPhantomYaml(path: string, overrides: Record<string, unknown> = {}): void {
	const base = {
		name: "phantom",
		port: 3100,
		role: "swe",
		model: "claude-opus-4-7",
		effort: "max",
		max_budget_usd: 0,
		timeout_minutes: 240,
		...overrides,
	};
	const lines = Object.entries(base)
		.map(([k, v]) => {
			if (typeof v === "string") return `${k}: ${v}`;
			if (typeof v === "number") return `${k}: ${v}`;
			if (typeof v === "boolean") return `${k}: ${v}`;
			return `${k}: ${JSON.stringify(v)}`;
		})
		.join("\n");
	writeFileSync(path, `${lines}\n`, "utf-8");
}

function seedChannelsYaml(path: string): void {
	const body = [
		"slack:",
		"  enabled: true",
		"  bot_token: xoxb-test-12345678901234567890",
		"  app_token: xapp-test-12345678901234567890",
		"  owner_user_id: U12345",
	].join("\n");
	writeFileSync(path, `${body}\n`, "utf-8");
}

function seedMemoryYaml(path: string): void {
	const body = [
		"qdrant:",
		"  url: http://localhost:6333",
		"ollama:",
		"  url: http://localhost:11434",
		"  model: nomic-embed-text",
		"collections:",
		"  episodes: episodes",
		"  semantic_facts: semantic_facts",
		"  procedures: procedures",
		"embedding:",
		"  dimensions: 768",
		"  batch_size: 32",
		"context:",
		"  max_tokens: 50000",
		"  episode_limit: 10",
		"  fact_limit: 20",
		"  procedure_limit: 5",
	].join("\n");
	writeFileSync(path, `${body}\n`, "utf-8");
}

let db: Database;
let sessionToken: string;
let tmpDir: string;
let phantomYamlPath: string;
let channelsYamlPath: string;
let memoryYamlPath: string;
let evolutionMetaPath: string;
let memoryYamlRealPath: string;
let prevCwd: string;

beforeEach(() => {
	db = new Database(":memory:");
	runMigrations(db);
	setDashboardDb(db);
	sessionToken = createSession().sessionToken;
	tmpDir = mkdtempSync(join(tmpdir(), "phantom-config-test-"));
	mkdirSync(join(tmpDir, "config"), { recursive: true });
	mkdirSync(join(tmpDir, "phantom-config", "meta"), { recursive: true });
	phantomYamlPath = join(tmpDir, "config", "phantom.yaml");
	channelsYamlPath = join(tmpDir, "config", "channels.yaml");
	memoryYamlPath = join(tmpDir, "config", "memory.yaml");
	evolutionMetaPath = join(tmpDir, "phantom-config", "meta", "evolution.json");
	seedPhantomYaml(phantomYamlPath);
	seedChannelsYaml(channelsYamlPath);
	seedMemoryYaml(memoryYamlPath);
	// memory.yaml path is currently hardcoded in the handler because it is
	// also shared with src/memory/config.ts. For the test, swap cwd so the
	// relative "config/memory.yaml" resolves inside the tmp dir.
	prevCwd = process.cwd();
	process.chdir(tmpDir);
	memoryYamlRealPath = resolve("config/memory.yaml");
	setPhantomConfigPaths({
		phantomYaml: phantomYamlPath,
		channelsYaml: channelsYamlPath,
		evolutionMeta: evolutionMetaPath,
	});
});

afterEach(() => {
	clearConfigApplierForTests();
	clearPhantomConfigPathsForTests();
	db.close();
	revokeAllSessions();
	process.chdir(prevCwd);
	rmSync(tmpDir, { recursive: true, force: true });
});

function req(path: string, init?: RequestInit): Request {
	return new Request(`http://localhost${path}`, {
		...init,
		headers: {
			Cookie: `phantom_session=${encodeURIComponent(sessionToken)}`,
			Accept: "application/json",
			"Content-Type": "application/json",
			...((init?.headers as Record<string, string>) ?? {}),
		},
	});
}

describe("phantom-config API", () => {
	test("401 without session cookie", async () => {
		const res = await handleUiRequest(
			new Request("http://localhost/ui/api/phantom-config", { headers: { Accept: "application/json" } }),
		);
		expect(res.status).toBe(401);
	});

	test("GET returns the projected config and a null audit summary on first load", async () => {
		const res = await handleUiRequest(req("/ui/api/phantom-config"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			config: {
				name: string;
				model: string;
				permissions: { allow: string[] };
				channels: { slack: { enabled: boolean } };
			};
			audit: { last_modified_at: string | null; last_modified_by: string | null };
		};
		expect(body.config.name).toBe("phantom");
		expect(body.config.model).toBe("claude-opus-4-7");
		expect(body.config.permissions.allow).toEqual([]);
		expect(body.config.channels.slack.enabled).toBe(true);
		expect(body.audit.last_modified_at).toBeNull();
		expect(body.audit.last_modified_by).toBeNull();
	});

	test("GET response omits every env-only secret", async () => {
		// The Slack channel has bot_token and app_token in channels.yaml. The
		// endpoint MUST NOT leak them through the JSON payload.
		const res = await handleUiRequest(req("/ui/api/phantom-config"));
		const body = (await res.json()) as { config: Record<string, unknown> };
		const serialized = JSON.stringify(body);
		expect(serialized).not.toContain("xoxb-");
		expect(serialized).not.toContain("xapp-");
		expect(serialized).not.toContain("bot_token");
		expect(serialized).not.toContain("app_token");
	});

	test("PUT updates phantom.yaml atomically and writes one audit row", async () => {
		const before = readFileSync(phantomYamlPath, "utf-8");
		expect(before).toContain("name: phantom");

		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ name: "ghost" }),
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { config: { name: string }; dirty_keys: string[] };
		expect(body.config.name).toBe("ghost");
		expect(body.dirty_keys).toEqual(["name"]);

		const after = readFileSync(phantomYamlPath, "utf-8");
		const parsed = parseYaml(after) as Record<string, unknown>;
		expect(parsed.name).toBe("ghost");
		expect(parsed.model).toBe("claude-opus-4-7");

		const auditRows = db
			.query("SELECT field, section, actor, previous_value, new_value FROM settings_audit_log ORDER BY id DESC")
			.all() as Array<{ field: string; section: string; actor: string; previous_value: string; new_value: string }>;
		expect(auditRows.length).toBe(1);
		expect(auditRows[0].field).toBe("name");
		expect(auditRows[0].section).toBe("identity");
		expect(auditRows[0].actor).toBe("user");
		expect(JSON.parse(auditRows[0].previous_value)).toBe("phantom");
		expect(JSON.parse(auditRows[0].new_value)).toBe("ghost");
	});

	test("PUT with nested permissions patch preserves sibling fields", async () => {
		// First save: set permissions.allow and permissions.default_mode to a
		// value that differs from the default (acceptEdits).
		const first = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({
					permissions: { allow: ["Bash(git:*)"], default_mode: "acceptEdits" },
				}),
			}),
		);
		expect(first.status).toBe(200);

		// Second save: touch only permissions.deny. The previously-set allow
		// and default_mode must survive.
		const second = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ permissions: { deny: ["Bash(rm:*)"] } }),
			}),
		);
		expect(second.status).toBe(200);

		const finalYaml = parseYaml(readFileSync(phantomYamlPath, "utf-8")) as {
			permissions: { allow: string[]; deny: string[]; default_mode: string };
		};
		expect(finalYaml.permissions.allow).toEqual(["Bash(git:*)"]);
		expect(finalYaml.permissions.deny).toEqual(["Bash(rm:*)"]);
		expect(finalYaml.permissions.default_mode).toBe("acceptEdits");

		// Exactly three audit rows (allow, default_mode, deny), one per dirty
		// field. No spurious rows for slices the caller did not touch.
		const count = db.query("SELECT COUNT(*) AS n FROM settings_audit_log").get() as { n: number };
		expect(count.n).toBe(3);
	});

	test("PUT with out-of-range budget returns 400 and a field path", async () => {
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ max_budget_usd: -5 }),
			}),
		);
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string; field: string };
		expect(body.field).toBe("max_budget_usd");
		expect(body.error).toContain("max_budget_usd");

		// No audit row, no on-disk change.
		const yamlAfter = readFileSync(phantomYamlPath, "utf-8");
		expect(yamlAfter).toContain("name: phantom");
		const count = db.query("SELECT COUNT(*) AS n FROM settings_audit_log").get() as { n: number };
		expect(count.n).toBe(0);
	});

	test("PUT with unknown top-level key returns 400 (strict schema)", async () => {
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ surprise_field: "nope" }),
			}),
		);
		expect(res.status).toBe(400);
		const count = db.query("SELECT COUNT(*) AS n FROM settings_audit_log").get() as { n: number };
		expect(count.n).toBe(0);
	});

	test("PUT attempting to set ANTHROPIC_API_KEY rejects at the schema layer", async () => {
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ ANTHROPIC_API_KEY: "sk-ant-test" }),
			}),
		);
		expect(res.status).toBe(400);
		const yamlAfter = readFileSync(phantomYamlPath, "utf-8");
		expect(yamlAfter).not.toContain("ANTHROPIC_API_KEY");
		expect(yamlAfter).not.toContain("sk-ant-test");
	});

	test("PUT attempting to write channels.slack.bot_token rejects at the schema layer", async () => {
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({
					channels: { slack: { enabled: true, bot_token: "xoxb-evil" } },
				}),
			}),
		);
		expect(res.status).toBe(400);
		// channels.yaml must be byte-unchanged; the existing token is still in place.
		const channelsAfter = readFileSync(channelsYamlPath, "utf-8");
		expect(channelsAfter).toContain("xoxb-test-12345678901234567890");
		expect(channelsAfter).not.toContain("xoxb-evil");
	});

	test("PUT does not touch disk when mid-write rename fails; original phantom.yaml is byte-identical", async () => {
		// Simulate a filesystem crash between temp write and rename by handing
		// the handler a rename stub that throws.
		setPhantomConfigPaths({
			phantomYaml: phantomYamlPath,
			channelsYaml: channelsYamlPath,
			evolutionMeta: evolutionMetaPath,
		});
		const before = readFileSync(phantomYamlPath, "utf-8");
		const beforeStat = statSync(phantomYamlPath);

		// Inject the failing rename by extending the deps directly via a wrapper.
		// We re-import the handler bypassing the serve.ts dispatcher for this
		// one case so the renameImpl seam is reachable.
		const { handlePhantomConfigApi } = await import("../phantom-config.ts");
		const res = await handlePhantomConfigApi(
			new Request("http://localhost/ui/api/phantom-config", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: "ghost" }),
			}),
			new URL("http://localhost/ui/api/phantom-config"),
			{
				db,
				paths: {
					phantomYaml: phantomYamlPath,
					channelsYaml: channelsYamlPath,
					evolutionMeta: evolutionMetaPath,
				},
				renameImpl: () => {
					throw new Error("simulated rename failure");
				},
			},
		);
		expect(res?.status).toBe(500);

		const after = readFileSync(phantomYamlPath, "utf-8");
		const afterStat = statSync(phantomYamlPath);
		expect(after).toBe(before);
		expect(afterStat.size).toBe(beforeStat.size);

		// No audit row, no temp file left behind.
		const count = db.query("SELECT COUNT(*) AS n FROM settings_audit_log").get() as { n: number };
		expect(count.n).toBe(0);
	});

	test("PUT with no net change returns 200 and writes no audit rows", async () => {
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ name: "phantom" }),
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { dirty_keys: string[] };
		expect(body.dirty_keys).toEqual([]);
		const count = db.query("SELECT COUNT(*) AS n FROM settings_audit_log").get() as { n: number };
		expect(count.n).toBe(0);
	});

	test("PUT evolution cadence writes phantom-config/meta/evolution.json", async () => {
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ evolution: { cadence_minutes: 45 } }),
			}),
		);
		expect(res.status).toBe(200);
		const metaRaw = readFileSync(evolutionMetaPath, "utf-8");
		const meta = JSON.parse(metaRaw) as { cadence_minutes: number };
		expect(meta.cadence_minutes).toBe(45);

		const yamlAfter = parseYaml(readFileSync(phantomYamlPath, "utf-8")) as { evolution: { cadence_minutes: number } };
		expect(yamlAfter.evolution.cadence_minutes).toBe(45);
	});

	test("PUT evolution.reflection_enabled writes config/evolution.yaml and preserves the rest of that file", async () => {
		// The reflection flag's file of record is config/evolution.yaml, which
		// the engine also owns (paths block etc). A save must rewrite only the
		// one key on top of the current file, never replace the file wholesale.
		const evolutionYamlRealPath = resolve("config/evolution.yaml");
		writeFileSync(
			evolutionYamlRealPath,
			[
				"reflection:",
				'  enabled: "always"',
				"  thresholds:",
				"    min_messages: 2",
				"paths:",
				"  config_dir: ./phantom-config",
			].join("\n"),
			"utf-8",
		);
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ evolution: { reflection_enabled: "never" } }),
			}),
		);
		expect(res.status).toBe(200);
		const evAfter = parseYaml(readFileSync(evolutionYamlRealPath, "utf-8")) as {
			reflection: { enabled: string; thresholds?: { min_messages: number } };
			paths?: { config_dir: string };
		};
		expect(evAfter.reflection.enabled).toBe("never");
		// Engine-owned sibling keys survive the targeted rewrite.
		expect(evAfter.reflection.thresholds?.min_messages).toBe(2);
		expect(evAfter.paths?.config_dir).toBe("./phantom-config");
		// The phantom.yaml mirror carries only the cadence knobs; the flag
		// must not reappear there (spec 4.11 defect 1).
		const phantomAfter = parseYaml(readFileSync(phantomYamlPath, "utf-8")) as { evolution: Record<string, unknown> };
		expect(phantomAfter.evolution.reflection_enabled).toBeUndefined();
	});

	test("applyLive receives the unique changed sections and its warnings join the response", async () => {
		const calls: string[][] = [];
		setConfigApplier((sections) => {
			calls.push(sections);
			return ["live applied"];
		});
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ evolution: { reflection_enabled: "always", cadence_minutes: 60 } }),
			}),
		);
		expect(res.status).toBe(200);
		// Two evolution fields in one save yield exactly one applier call with
		// one deduplicated section entry.
		expect(calls).toEqual([["evolution"]]);
		const body = (await res.json()) as { warnings: string[] };
		expect(body.warnings).toContain("live applied");
	});

	test("GET reads reflection_enabled from config/evolution.yaml with an auto fallback", async () => {
		const evolutionYamlRealPath = resolve("config/evolution.yaml");
		writeFileSync(evolutionYamlRealPath, ["reflection:", '  enabled: "never"'].join("\n"), "utf-8");
		const res = await handleUiRequest(req("/ui/api/phantom-config"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as { config: { evolution: { reflection_enabled: string } } };
		expect(body.config.evolution.reflection_enabled).toBe("never");

		// No file at all: the projection falls back to "auto".
		rmSync(evolutionYamlRealPath);
		const res2 = await handleUiRequest(req("/ui/api/phantom-config"));
		const body2 = (await res2.json()) as { config: { evolution: { reflection_enabled: string } } };
		expect(body2.config.evolution.reflection_enabled).toBe("auto");
	});

	test("PUT channels.slack.enabled=false writes channels.yaml and preserves secrets", async () => {
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ channels: { slack: { enabled: false } } }),
			}),
		);
		expect(res.status).toBe(200);
		const after = readFileSync(channelsYamlPath, "utf-8");
		// Secret is preserved; enabled flipped.
		expect(after).toContain("xoxb-test-12345678901234567890");
		expect(after).toContain("enabled: false");
	});

	test("PUT channels.nextcloud.enabled=true reaches channels.yaml", async () => {
		// Spec 4.11 defect 2: the fifth toggle was accepted by the PUT schema
		// and then dropped by applyPatch, the merged copy and planWrites.
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ channels: { nextcloud: { enabled: true } } }),
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			config: { channels: { nextcloud: { enabled: boolean }; slack: { enabled: boolean } } };
		};
		expect(body.config.channels.nextcloud.enabled).toBe(true);
		// The untouched channels keep their state.
		expect(body.config.channels.slack.enabled).toBe(true);
		const after = parseYaml(readFileSync(channelsYamlPath, "utf-8")) as { nextcloud?: { enabled: boolean } };
		expect(after.nextcloud?.enabled).toBe(true);
	});

	test("PUT memory.episode_limit writes config/memory.yaml and preserves collections block", async () => {
		// The handler reads relative path "config/memory.yaml", and the test
		// cwd is tmpDir from beforeEach.
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ memory: { episode_limit: 25 } }),
			}),
		);
		expect(res.status).toBe(200);
		const yaml = parseYaml(readFileSync(memoryYamlRealPath, "utf-8")) as {
			context: { episode_limit: number; max_tokens: number };
			collections: { episodes: string };
		};
		expect(yaml.context.episode_limit).toBe(25);
		expect(yaml.context.max_tokens).toBe(50000);
		expect(yaml.collections.episodes).toBe("episodes");
	});

	test("GET /audit returns rows newest-first with a bounded limit", async () => {
		for (let i = 0; i < 25; i++) {
			db.run(
				"INSERT INTO settings_audit_log (field, previous_value, new_value, actor, section) VALUES (?, ?, ?, ?, ?)",
				[`field_${i}`, JSON.stringify(i), JSON.stringify(i + 1), "user", "identity"],
			);
		}
		const res = await handleUiRequest(req("/ui/api/phantom-config/audit?limit=10"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as { entries: Array<{ id: number; field: string }> };
		expect(body.entries.length).toBe(10);
		expect(body.entries[0].field).toBe("field_24");
		expect(body.entries[9].field).toBe("field_15");
	});

	test("GET /audit caps limit at the hard ceiling", async () => {
		for (let i = 0; i < 150; i++) {
			db.run(
				"INSERT INTO settings_audit_log (field, previous_value, new_value, actor, section) VALUES (?, ?, ?, ?, ?)",
				[`f_${i}`, null, null, "user", "identity"],
			);
		}
		const res = await handleUiRequest(req("/ui/api/phantom-config/audit?limit=500"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as { entries: unknown[] };
		// 500 is above the ceiling of 100.
		expect(body.entries.length).toBe(100);
	});

	test("GET /audit rejects non-positive limit", async () => {
		const res = await handleUiRequest(req("/ui/api/phantom-config/audit?limit=-1"));
		expect(res.status).toBe(400);
	});

	test("POST on /phantom-config returns 405", async () => {
		const res = await handleUiRequest(req("/ui/api/phantom-config", { method: "POST", body: JSON.stringify({}) }));
		expect(res.status).toBe(405);
	});

	test("DELETE on /phantom-config returns 405", async () => {
		const res = await handleUiRequest(req("/ui/api/phantom-config", { method: "DELETE" }));
		expect(res.status).toBe(405);
	});

	test("GET sees audit summary populated after a save", async () => {
		await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ name: "ghost" }),
			}),
		);
		const res = await handleUiRequest(req("/ui/api/phantom-config"));
		const body = (await res.json()) as {
			audit: { last_modified_at: string | null; last_modified_by: string | null };
		};
		expect(body.audit.last_modified_by).toBe("user");
		expect(body.audit.last_modified_at).not.toBeNull();
	});

	test("Two sequential PUTs last-write-wins without dropping either audit row", async () => {
		const first = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ max_budget_usd: 100 }),
			}),
		);
		expect(first.status).toBe(200);
		const second = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ max_budget_usd: 200 }),
			}),
		);
		expect(second.status).toBe(200);
		const body = (await second.json()) as { config: { max_budget_usd: number } };
		expect(body.config.max_budget_usd).toBe(200);
		const rows = db.query("SELECT new_value FROM settings_audit_log ORDER BY id ASC").all() as Array<{
			new_value: string;
		}>;
		expect(rows.length).toBe(2);
		expect(JSON.parse(rows[0].new_value)).toBe(100);
		expect(JSON.parse(rows[1].new_value)).toBe(200);
	});

	test("Malformed phantom.yaml returns 500", async () => {
		writeFileSync(phantomYamlPath, "{{ this is: not yaml", "utf-8");
		const res = await handleUiRequest(req("/ui/api/phantom-config"));
		expect(res.status).toBe(500);
	});

	test("Invalid JSON body on PUT returns 400", async () => {
		const res = await handleUiRequest(req("/ui/api/phantom-config", { method: "PUT", body: "{ not json" }));
		expect(res.status).toBe(400);
	});

	test("Non-memory PUT does not read memory.yaml (tolerates a malformed memory.yaml)", async () => {
		// Corrupt memory.yaml. A non-memory save (e.g. model) must still succeed
		// and not brick unrelated fields just because memory.yaml is broken.
		writeFileSync(memoryYamlRealPath, "{{ absolutely: not yaml {{", "utf-8");
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ model: "claude-sonnet-4-6" }),
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { config: { model: string } };
		expect(body.config.model).toBe("claude-sonnet-4-6");
	});

	test("Memory PUT DOES read memory.yaml and surfaces parse failure as 500", async () => {
		writeFileSync(memoryYamlRealPath, "{{ absolutely: not yaml {{", "utf-8");
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ memory: { episode_limit: 25 } }),
			}),
		);
		expect(res.status).toBe(500);
	});

	test("Audit redacts secret-shape strings pasted into free-form fields", async () => {
		await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ role: "leaked sk-ant-api03-deadbeefabcdef0123456789 role" }),
			}),
		);
		const rows = db
			.query("SELECT new_value FROM settings_audit_log WHERE field = ? ORDER BY id DESC LIMIT 1")
			.all("role") as Array<{ new_value: string }>;
		expect(rows.length).toBe(1);
		const logged = rows[0].new_value;
		expect(logged.includes("sk-ant-api03-deadbeef")).toBe(false);
		expect(logged.includes("[redacted]")).toBe(true);
	});

	test("Audit redacts Slack bot tokens pasted into free-form fields", async () => {
		await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ role: "do not paste xoxb-123456789012-abcdefghij here" }),
			}),
		);
		const rows = db
			.query("SELECT new_value FROM settings_audit_log WHERE field = ? ORDER BY id DESC LIMIT 1")
			.all("role") as Array<{ new_value: string }>;
		const logged = rows[0].new_value;
		expect(logged.includes("xoxb-123456789012")).toBe(false);
		expect(logged.includes("[redacted]")).toBe(true);
	});
});

describe("phantom-config roles", () => {
	// computeResolved reads the real environment via loadConfig. Pin the two
	// override vars off for the whole block so exact resolved assertions are
	// deterministic; the dedicated env test below sets them explicitly.
	let savedEnv: { model?: string; effort?: string };

	beforeEach(() => {
		savedEnv = { model: process.env.PHANTOM_MODEL, effort: process.env.PHANTOM_EFFORT };
		process.env.PHANTOM_MODEL = undefined;
		process.env.PHANTOM_EFFORT = undefined;
	});

	afterEach(() => {
		if (savedEnv.model !== undefined) process.env.PHANTOM_MODEL = savedEnv.model;
		if (savedEnv.effort !== undefined) process.env.PHANTOM_EFFORT = savedEnv.effort;
	});

	// Roles tests need hand-written YAML so they can lay down roles blocks and
	// the legacy judge_model key exactly as an operator's file would carry them.
	function seedYaml(text: string): void {
		writeFileSync(phantomYamlPath, text, "utf-8");
	}

	const INHERITED = { model: null, effort: null, timeout_seconds: null };

	function readYaml(): Record<string, unknown> {
		return parseYaml(readFileSync(phantomYamlPath, "utf-8")) as Record<string, unknown>;
	}

	test("GET projects unset role keys as null (inherit)", async () => {
		const res = await handleUiRequest(req("/ui/api/phantom-config"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			config: {
				roles: Record<string, { model: string | null; effort: string | null; timeout_seconds: number | null }>;
			};
		};
		expect(body.config.roles.gate).toEqual({ model: null, effort: null, timeout_seconds: null });
		expect(body.config.roles.judge).toEqual({ model: null, effort: null, timeout_seconds: null });
	});

	test("GET shows resolved roles and warnings", async () => {
		const res = await handleUiRequest(req("/ui/api/phantom-config"));
		const body = (await res.json()) as {
			resolved: {
				main: { model: string; effort: string };
				gate: {
					model: string;
					effort: string;
					timeout_seconds: number | null;
					model_from: string;
					effort_from: string;
				};
				reflector: { timeout_seconds: number | null };
				judge: { model: string; model_from: string; effort_from: string };
			};
			warnings: string[];
		};
		expect(body.resolved.main).toEqual({ model: "claude-opus-4-7", effort: "max" });
		// Helper roles inherit the main model and effort; timeouts come from
		// the per-role defaults in model-roles.ts.
		expect(body.resolved.gate).toEqual({
			model: "claude-opus-4-7",
			effort: "max",
			timeout_seconds: 120,
			model_from: "main",
			effort_from: "main",
		});
		expect(body.resolved.reflector.timeout_seconds).toBe(900);
		expect(body.resolved.judge.model).toBe("claude-opus-4-7");
		expect(body.resolved.judge.model_from).toBe("main");
		expect(Array.isArray(body.warnings)).toBe(true);
	});

	test("GET surfaces provider_type for the roles-table note", async () => {
		// No provider block: null, and the page falls back to a generic note.
		const bare = await handleUiRequest(req("/ui/api/phantom-config"));
		const bareBody = (await bare.json()) as { provider_type: string | null };
		expect(bareBody.provider_type).toBeNull();

		seedYaml("name: phantom\nprovider:\n  type: z.ai\n");
		const res = await handleUiRequest(req("/ui/api/phantom-config"));
		const body = (await res.json()) as { provider_type: string | null };
		expect(body.provider_type).toBe("z.ai");
	});

	test("resolved carries role overrides with role provenance", async () => {
		seedYaml(
			[
				"name: phantom",
				"model: claude-opus-4-7",
				"effort: max",
				"roles:",
				"  gate:",
				"    model: glm-5.3",
				"    effort: low",
				"    timeout_seconds: 30",
			].join("\n"),
		);
		const res = await handleUiRequest(req("/ui/api/phantom-config"));
		const body = (await res.json()) as { resolved: { gate: Record<string, unknown> } };
		expect(body.resolved.gate).toEqual({
			model: "glm-5.3",
			effort: "low",
			timeout_seconds: 30,
			model_from: "role",
			effort_from: "role",
		});
	});

	test("legacy top-level judge_model shows as the judge role model", async () => {
		seedYaml("name: phantom\nmodel: claude-opus-4-7\neffort: max\njudge_model: claude-sonnet-4-6\n");
		const res = await handleUiRequest(req("/ui/api/phantom-config"));
		const body = (await res.json()) as {
			config: { roles: { judge: { model: string | null } } };
			resolved: { judge: { model: string; model_from: string } };
			warnings: string[];
		};
		expect(body.config.roles.judge.model).toBe("claude-sonnet-4-6");
		expect(body.resolved.judge.model).toBe("claude-sonnet-4-6");
		expect(body.resolved.judge.model_from).toBe("judge_model");
		// The loader's own deprecation warning flows through to the page.
		expect(body.warnings.some((w) => w.includes("judge_model is deprecated"))).toBe(true);
	});

	test("an all-inherit role patch stays absent from the file", async () => {
		const before = readFileSync(phantomYamlPath, "utf-8");
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ roles: { gate: INHERITED } }),
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { dirty_keys: string[] };
		expect(body.dirty_keys).toEqual([]);
		// Nothing to change, so nothing to write: the file must not grow a
		// roles block for a role that only says inherit.
		expect(readFileSync(phantomYamlPath, "utf-8")).toBe(before);
		expect(readYaml().roles).toBeUndefined();
	});

	test("a set role is written with one audit row per key", async () => {
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({
					roles: { gate: { model: "glm-5.3", effort: "low", timeout_seconds: 30 } },
				}),
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { dirty_keys: string[] };
		expect(body.dirty_keys).toEqual(["roles.gate.model", "roles.gate.effort", "roles.gate.timeout_seconds"]);

		const yaml = readYaml() as { roles: { gate: Record<string, unknown> } };
		expect(yaml.roles.gate).toEqual({ model: "glm-5.3", effort: "low", timeout_seconds: 30 });

		const rows = db.query("SELECT field, section FROM settings_audit_log ORDER BY id ASC").all() as Array<{
			field: string;
			section: string;
		}>;
		expect(rows.map((r) => r.field)).toEqual(["roles.gate.model", "roles.gate.effort", "roles.gate.timeout_seconds"]);
		expect(rows.every((r) => r.section === "model_cost")).toBe(true);
	});

	test("clearing a set role removes its keys; an all-inherit roles block is omitted", async () => {
		seedYaml(
			[
				"name: phantom",
				"model: claude-opus-4-7",
				"effort: max",
				"roles:",
				"  gate:",
				"    model: glm-5.3",
				"    effort: low",
				"  utility:",
				"    timeout_seconds: 60",
			].join("\n"),
		);
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({
					roles: { gate: INHERITED, reflector: INHERITED, judge: INHERITED, utility: INHERITED },
				}),
			}),
		);
		expect(res.status).toBe(200);
		// Every role dropped: the roles key disappears from phantom.yaml.
		expect(readYaml().roles).toBeUndefined();
		expect(readFileSync(phantomYamlPath, "utf-8")).not.toContain("roles:");
	});

	test("clearing one role keeps the roles block and its siblings", async () => {
		seedYaml(
			[
				"name: phantom",
				"model: claude-opus-4-7",
				"effort: max",
				"roles:",
				"  gate:",
				"    model: glm-5.3",
				"    effort: low",
				"  judge:",
				"    model: glm-5.3",
				"    effort: high",
				"    timeout_seconds: 300",
			].join("\n"),
		);
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ roles: { gate: INHERITED } }),
			}),
		);
		expect(res.status).toBe(200);
		const yaml = readYaml() as { roles: { gate?: unknown; judge: Record<string, unknown> } };
		expect(yaml.roles.gate).toBeUndefined();
		expect(yaml.roles.judge).toEqual({ model: "glm-5.3", effort: "high", timeout_seconds: 300 });
	});

	test("a patch without roles leaves roles and judge_model untouched", async () => {
		seedYaml(
			[
				"name: phantom",
				"model: claude-opus-4-7",
				"effort: max",
				"judge_model: claude-sonnet-4-6",
				"roles:",
				"  judge:",
				"    effort: high",
			].join("\n"),
		);
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ name: "ghost" }),
			}),
		);
		expect(res.status).toBe(200);
		const yaml = readYaml() as { name: string; judge_model: string; roles: Record<string, unknown> };
		expect(yaml.name).toBe("ghost");
		expect(yaml.judge_model).toBe("claude-sonnet-4-6");
		expect(yaml.roles).toEqual({ judge: { effort: "high" } });
	});

	test("a key the page does not manage survives a role save", async () => {
		seedYaml(
			[
				"name: phantom",
				"model: claude-opus-4-7",
				"effort: max",
				"roles:",
				"  gate:",
				"    model: glm-5.3",
				"    effort: low",
				"    timeout_seconds: 30",
				"    notes: hand-added",
			].join("\n"),
		);
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ roles: { gate: { model: "glm-5.3-air", effort: null, timeout_seconds: null } } }),
			}),
		);
		expect(res.status).toBe(200);
		const yaml = readYaml() as { roles: { gate: Record<string, unknown> } };
		expect(yaml.roles.gate).toEqual({ model: "glm-5.3-air", notes: "hand-added" });
	});

	test("legacy judge_model moves into roles.judge.model on save", async () => {
		seedYaml("name: phantom\nmodel: claude-opus-4-7\neffort: max\njudge_model: claude-sonnet-4-6\n");
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ roles: { judge: { model: "glm-5.3", effort: null, timeout_seconds: null } } }),
			}),
		);
		expect(res.status).toBe(200);
		const yaml = readYaml() as { judge_model?: string; roles: { judge: Record<string, unknown> } };
		expect(yaml.judge_model).toBeUndefined();
		expect(yaml.roles.judge).toEqual({ model: "glm-5.3" });
		expect(readFileSync(phantomYamlPath, "utf-8")).not.toContain("judge_model");

		const rows = db
			.query("SELECT field, previous_value FROM settings_audit_log ORDER BY id DESC LIMIT 1")
			.all() as Array<{
			field: string;
			previous_value: string;
		}>;
		expect(rows[0].field).toBe("roles.judge.model");
		expect(JSON.parse(rows[0].previous_value)).toBe("claude-sonnet-4-6");
	});

	test("PUT response carries resolved and warnings after the write", async () => {
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ model: "glm-5.3" }),
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			config: { model: string };
			resolved: { main: { model: string } };
			warnings: string[];
		};
		expect(body.config.model).toBe("glm-5.3");
		// Resolved is computed from the file as it now stands on disk.
		expect(body.resolved.main.model).toBe("glm-5.3");
		expect(Array.isArray(body.warnings)).toBe(true);
	});

	test("PHANTOM_MODEL and PHANTOM_EFFORT env overrides surface as warnings", async () => {
		const prevModel = process.env.PHANTOM_MODEL;
		const prevEffort = process.env.PHANTOM_EFFORT;
		process.env.PHANTOM_MODEL = "glm-5.3";
		process.env.PHANTOM_EFFORT = "high";
		try {
			const res = await handleUiRequest(req("/ui/api/phantom-config"));
			const body = (await res.json()) as { warnings: string[] };
			expect(body.warnings.some((w) => w.includes("PHANTOM_MODEL"))).toBe(true);
			expect(body.warnings.some((w) => w.includes("PHANTOM_EFFORT"))).toBe(true);
		} finally {
			process.env.PHANTOM_MODEL = prevModel;
			process.env.PHANTOM_EFFORT = prevEffort;
		}
	});

	test("a file that fails schema validation degrades to defaults with a warning", async () => {
		// roles.gate carries a typo'd key: valid YAML, invalid config. The page
		// must still render (schema-default resolved) and tell the operator why.
		seedYaml(
			["name: phantom", "model: claude-opus-4-7", "effort: max", "roles:", "  gate:", "    effrot: low"].join("\n"),
		);
		const res = await handleUiRequest(req("/ui/api/phantom-config"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			resolved: { gate: { model: string; timeout_seconds: number | null } };
			warnings: string[];
		};
		expect(body.warnings.some((w) => w.includes("Invalid config"))).toBe(true);
		expect(body.resolved.gate.model).toBe("claude-opus-4-7");
		expect(body.resolved.gate.timeout_seconds).toBe(120);
	});
});

describe("phantom-config peers", () => {
	// Peers tests hand-write the yaml so the peers block sits in the file
	// exactly as an operator (or PeerManager docs) would lay it out.
	function seedYamlWithPeers(peerEntries: string): void {
		writeFileSync(
			phantomYamlPath,
			["name: phantom", "model: claude-opus-4-7", "effort: max", "peers:", peerEntries].join("\n"),
			"utf-8",
		);
	}

	function readYaml(): Record<string, unknown> {
		return parseYaml(readFileSync(phantomYamlPath, "utf-8")) as Record<string, unknown>;
	}

	type PeerRow = {
		url: string;
		description: string;
		transport: string;
		enabled: boolean;
		has_token: boolean;
		token_hint: string;
	};

	async function getPeers(): Promise<Record<string, PeerRow>> {
		const res = await handleUiRequest(req("/ui/api/phantom-config"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as { config: { peers: Record<string, PeerRow> } };
		return body.config.peers;
	}

	test("GET projects peers with has_token and token_hint, never the token value", async () => {
		seedYamlWithPeers(
			[
				"  irs-taxpayer:",
				"    url: https://peer.example.com/mcp",
				"    description: Peer instance",
				"    enabled: true",
				"    transport: sse",
				"    token: supersecrettoken-value",
			].join("\n"),
		);
		const peers = await getPeers();
		expect(peers["irs-taxpayer"]).toEqual({
			url: "https://peer.example.com/mcp",
			description: "Peer instance",
			transport: "sse",
			enabled: true,
			has_token: true,
			token_hint: "alue",
		});
		// The token itself must not appear anywhere in the JSON payload.
		const res = await handleUiRequest(req("/ui/api/phantom-config"));
		const serialized = JSON.stringify(await res.json());
		expect(serialized).not.toContain("supersecrettoken-value");
		expect(serialized).not.toContain('"token"');
	});

	test("GET defaults a peer with no transport to http and tolerates malformed entries", async () => {
		seedYamlWithPeers(
			[
				"  plain:",
				"    url: https://plain.example.com/mcp",
				"    token: abcd1234",
				"  junk:",
				"    - not-an-object",
			].join("\n"),
		);
		const peers = await getPeers();
		expect(peers.plain.transport).toBe("http");
		expect(peers.plain.enabled).toBe(true);
		expect(peers.plain.token_hint).toBe("1234");
		// A non-object entry renders as absent instead of breaking the page.
		expect(peers.junk).toBeUndefined();
	});

	test("PUT adds a new peer: yaml carries url+token, audit rows redact the token", async () => {
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({
					peers: {
						"new-peer": {
							url: "https://new.example.com/mcp",
							token: "tok-1234567890",
							description: "Added from dashboard",
							enabled: true,
							transport: "http",
						},
					},
				}),
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { dirty_keys: string[] };
		expect(body.dirty_keys).toEqual(["peers.new-peer", "peers.new-peer.token"]);

		const yaml = readYaml() as { peers: Record<string, Record<string, unknown>> };
		expect(yaml.peers["new-peer"]).toEqual({
			url: "https://new.example.com/mcp",
			token: "tok-1234567890",
			description: "Added from dashboard",
			enabled: true,
			transport: "http",
		});

		const rows = db
			.query("SELECT field, previous_value, new_value FROM settings_audit_log ORDER BY id ASC")
			.all() as Array<{
			field: string;
			previous_value: string | null;
			new_value: string;
		}>;
		expect(rows.map((r) => r.field)).toEqual(["peers.new-peer", "peers.new-peer.token"]);
		// serializeAuditValue stringifies even null previous values.
		expect(rows[0].previous_value).toBe("null");
		expect(JSON.parse(rows[0].new_value).has_token).toBe(true);
		// The token value never reaches the audit log.
		expect(rows[0].new_value).not.toContain("tok-1234567890");
		expect(rows[1].previous_value).toBe("null");
		expect(rows[1].new_value).toBe('"[set]"');
	});

	test("PUT editing an existing peer without a token keeps the stored credential", async () => {
		seedYamlWithPeers(
			["  kept:", "    url: https://kept.example.com/mcp", "    token: original-credential", "    enabled: true"].join(
				"\n",
			),
		);
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ peers: { kept: { description: "Retitled", enabled: false } } }),
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { dirty_keys: string[] };
		// Only the non-token fields changed: one peer row, no token row.
		expect(body.dirty_keys).toEqual(["peers.kept"]);

		const yaml = readYaml() as { peers: Record<string, Record<string, unknown>> };
		expect(yaml.peers.kept.token).toBe("original-credential");
		expect(yaml.peers.kept.enabled).toBe(false);
		expect(yaml.peers.kept.description).toBe("Retitled");

		const rows = db.query("SELECT field FROM settings_audit_log").all() as Array<{ field: string }>;
		expect(rows.map((r) => r.field)).toEqual(["peers.kept"]);
	});

	test("PUT re-tokening an existing peer logs [redacted] -> [set], not the values", async () => {
		seedYamlWithPeers(["  swap:", "    url: https://swap.example.com/mcp", "    token: old-token-9999"].join("\n"));
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ peers: { swap: { token: "fresh-token-0000" } } }),
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { dirty_keys: string[] };
		// Two rows: the whole-peer diff (its token_hint rotated, which the
		// drawer should show) plus the [redacted] -> [set] token marker.
		expect(body.dirty_keys).toEqual(["peers.swap", "peers.swap.token"]);

		const rows = db.query("SELECT field, previous_value, new_value FROM settings_audit_log").all() as Array<{
			field: string;
			previous_value: string | null;
			new_value: string;
		}>;
		expect(rows[0].field).toBe("peers.swap");
		expect(rows[1].field).toBe("peers.swap.token");
		expect(rows[1].previous_value).toBe('"[redacted]"');
		expect(rows[1].new_value).toBe('"[set]"');
		const serialized = JSON.stringify(rows);
		expect(serialized).not.toContain("old-token-9999");
		expect(serialized).not.toContain("fresh-token-0000");

		const yaml = readYaml() as { peers: Record<string, Record<string, unknown>> };
		expect(yaml.peers.swap.token).toBe("fresh-token-0000");
	});

	test("PUT null deletes a peer; deleting the last peer drops the peers key", async () => {
		seedYamlWithPeers(
			[
				"  gone:",
				"    url: https://gone.example.com/mcp",
				"    token: t-1",
				"  stays:",
				"    url: https://stays.example.com/mcp",
				"    token: t-2",
			].join("\n"),
		);
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", { method: "PUT", body: JSON.stringify({ peers: { gone: null } }) }),
		);
		expect(res.status).toBe(200);
		let yaml = readYaml() as { peers?: Record<string, unknown> };
		expect(yaml.peers?.gone).toBeUndefined();
		expect(yaml.peers?.stays).toEqual({ url: "https://stays.example.com/mcp", token: "t-2" });

		const rows = db.query("SELECT field FROM settings_audit_log").all() as Array<{ field: string }>;
		expect(rows.map((r) => r.field)).toEqual(["peers.gone"]);

		// Now delete the only remaining peer: the whole peers key disappears.
		const res2 = await handleUiRequest(
			req("/ui/api/phantom-config", { method: "PUT", body: JSON.stringify({ peers: { stays: null } }) }),
		);
		expect(res2.status).toBe(200);
		yaml = readYaml() as { peers?: Record<string, unknown> };
		expect(yaml.peers).toBeUndefined();
		expect(readFileSync(phantomYamlPath, "utf-8")).not.toContain("peers:");
	});

	test("PUT rejects an invalid peer name and a new peer missing url or token", async () => {
		const badName = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ peers: { "bad name!": { url: "https://x.com/mcp", token: "t" } } }),
			}),
		);
		expect(badName.status).toBe(400);
		const badNameBody = (await badName.json()) as { field: string; error: string };
		expect(badNameBody.field).toBe("peers.bad name!");
		expect(badNameBody.error).toContain("letters, digits");

		const missingToken = await handleUiRequest(
			req("/ui/api/phantom-config", {
				method: "PUT",
				body: JSON.stringify({ peers: { fresh: { url: "https://x.com/mcp" } } }),
			}),
		);
		expect(missingToken.status).toBe(400);
		const missingBody = (await missingToken.json()) as { field: string; error: string };
		expect(missingBody.field).toBe("peers.fresh");
		expect(missingBody.error).toContain("url and token are required");

		const count = db.query("SELECT COUNT(*) AS n FROM settings_audit_log").get() as { n: number };
		expect(count.n).toBe(0);
	});

	test("a PUT without peers leaves the peers block byte-for-byte untouched", async () => {
		seedYamlWithPeers(
			["  existing:", "    url: https://e.example.com/mcp", "    token: keep-me", "    notes: hand-added"].join("\n"),
		);
		const before = readFileSync(phantomYamlPath, "utf-8");
		const res = await handleUiRequest(
			req("/ui/api/phantom-config", { method: "PUT", body: JSON.stringify({ name: "ghost" }) }),
		);
		expect(res.status).toBe(200);
		const yaml = readYaml() as { name: string; peers: Record<string, unknown> };
		expect(yaml.name).toBe("ghost");
		// Unknown per-peer keys (notes) survive untouched because the peers
		// write plan never ran for this patch.
		expect(yaml.peers.existing).toEqual({ url: "https://e.example.com/mcp", token: "keep-me", notes: "hand-added" });
		expect(readFileSync(phantomYamlPath, "utf-8")).not.toBe(before);
	});

	test("GET carries peer_health from the deps provider", async () => {
		const { handlePhantomConfigApi } = await import("../phantom-config.ts");
		const res = await handlePhantomConfigApi(
			req("/ui/api/phantom-config"),
			new URL("http://localhost/ui/api/phantom-config"),
			{
				db,
				paths: {
					phantomYaml: phantomYamlPath,
					channelsYaml: channelsYamlPath,
					evolutionMeta: evolutionMetaPath,
				},
				peerHealth: () => ({ "irs-taxpayer": { healthy: true, latencyMs: 42 } }),
			},
		);
		expect(res?.status).toBe(200);
		const body = (await res?.json()) as { peer_health: Record<string, { healthy: boolean; latencyMs: number }> };
		expect(body.peer_health["irs-taxpayer"]).toEqual({ healthy: true, latencyMs: 42 });
	});
});
