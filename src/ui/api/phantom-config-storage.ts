// Storage layer for /ui/api/phantom-config.
//
// Reads phantom.yaml + channels.yaml + phantom-config/meta/evolution.json +
// config/memory.yaml off disk and projects them into the UI shape. Also owns
// the deep-merge + write plan for PUTs. The handler in phantom-config.ts
// orchestrates this module; keeping the IO + projection pieces here makes the
// handler thin enough to audit at a glance.

import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { loadConfig } from "../../config/loader.ts";
import { type HelperRole, modelRoleWarnings, resolveModelRole } from "../../config/model-roles.ts";
import {
	EffortSchema,
	EvolutionUiConfigSchema,
	PermissionsConfigSchema,
	PhantomConfigSchema,
} from "../../config/schemas.ts";
import type { PhantomConfig } from "../../config/types.ts";
import type {
	AppliedChange,
	PhantomConfigForUi,
	PhantomConfigPaths,
	PhantomConfigPut,
	ResolvedRoleUi,
	ResolvedRolesUi,
	RoleUi,
	SectionKey,
} from "./phantom-config-schemas.ts";

// Schema-derived fallbacks for partially-configured deployments. Sourced from
// PhantomConfigSchema so the UI defaults can never drift from what a fresh
// phantom init writes (and so no model id literal lives in this file).
const SCHEMA_DEFAULTS: PhantomConfig = PhantomConfigSchema.parse({ name: "phantom" });

const DEFAULT_PATHS: PhantomConfigPaths = {
	phantomYaml: "config/phantom.yaml",
	channelsYaml: "config/channels.yaml",
	evolutionMeta: "phantom-config/meta/evolution.json",
};

export function resolvePaths(overrides?: Partial<PhantomConfigPaths>): PhantomConfigPaths {
	return {
		phantomYaml: overrides?.phantomYaml ?? DEFAULT_PATHS.phantomYaml,
		channelsYaml: overrides?.channelsYaml ?? DEFAULT_PATHS.channelsYaml,
		evolutionMeta: overrides?.evolutionMeta ?? DEFAULT_PATHS.evolutionMeta,
	};
}

export type ReadResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function readYamlFile(path: string): ReadResult<Record<string, unknown>> {
	if (!existsSync(path)) return { ok: true, value: {} };
	let raw: string;
	try {
		raw = readFileSync(path, "utf-8");
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, error: `Failed to read ${path}: ${msg}` };
	}
	let parsed: unknown;
	try {
		parsed = parseYaml(raw);
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, error: `Invalid YAML at ${path}: ${msg}` };
	}
	if (parsed == null) return { ok: true, value: {} };
	if (typeof parsed !== "object" || Array.isArray(parsed)) {
		return { ok: false, error: `${path} must be a YAML object at the top level` };
	}
	return { ok: true, value: parsed as Record<string, unknown> };
}

export function readJsonFile(path: string): ReadResult<Record<string, unknown>> {
	if (!existsSync(path)) return { ok: true, value: {} };
	let raw: string;
	try {
		raw = readFileSync(path, "utf-8");
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, error: `Failed to read ${path}: ${msg}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, error: `Invalid JSON at ${path}: ${msg}` };
	}
	if (parsed == null) return { ok: true, value: {} };
	if (typeof parsed !== "object" || Array.isArray(parsed)) {
		return { ok: false, error: `${path} must be a JSON object at the top level` };
	}
	return { ok: true, value: parsed as Record<string, unknown> };
}

export type LoadedConfig = {
	phantom: Record<string, unknown>;
	channels: Record<string, unknown>;
	evolutionMeta: Record<string, unknown>;
};

export function loadAllConfig(paths: PhantomConfigPaths): ReadResult<LoadedConfig> {
	const phantom = readYamlFile(paths.phantomYaml);
	if (!phantom.ok) return phantom;
	const channels = readYamlFile(paths.channelsYaml);
	if (!channels.ok) return channels;
	const evolutionMeta = readJsonFile(paths.evolutionMeta);
	if (!evolutionMeta.ok) return evolutionMeta;
	return {
		ok: true,
		value: {
			phantom: phantom.value,
			channels: channels.value,
			evolutionMeta: evolutionMeta.value,
		},
	};
}

function readMemoryConfig(): PhantomConfigForUi["memory"] {
	const res = readYamlFile("config/memory.yaml");
	const fallback: PhantomConfigForUi["memory"] = {
		qdrant_url: "http://localhost:6333",
		ollama_url: "http://localhost:11434",
		embedding_model: "nomic-embed-text",
		episode_limit: 10,
		fact_limit: 20,
		procedure_limit: 5,
	};
	if (!res.ok) return fallback;
	const m = res.value;
	const qdrant = (m.qdrant as Record<string, unknown> | undefined) ?? {};
	const ollama = (m.ollama as Record<string, unknown> | undefined) ?? {};
	const context = (m.context as Record<string, unknown> | undefined) ?? {};
	return {
		qdrant_url: typeof qdrant.url === "string" ? qdrant.url : fallback.qdrant_url,
		ollama_url: typeof ollama.url === "string" ? ollama.url : fallback.ollama_url,
		embedding_model: typeof ollama.model === "string" ? ollama.model : fallback.embedding_model,
		episode_limit: typeof context.episode_limit === "number" ? context.episode_limit : fallback.episode_limit,
		fact_limit: typeof context.fact_limit === "number" ? context.fact_limit : fallback.fact_limit,
		procedure_limit: typeof context.procedure_limit === "number" ? context.procedure_limit : fallback.procedure_limit,
	};
}

// The provider type from phantom.yaml, for the settings page's note under
// the roles table ("Model ids are sent to <provider type> exactly as
// written"). Response-only: the provider block is env-keyed and is never
// editable through this endpoint.
export function providerTypeOf(loaded: LoadedConfig): string | null {
	const provider = loaded.phantom.provider;
	if (provider == null || typeof provider !== "object") return null;
	const t = (provider as Record<string, unknown>).type;
	return typeof t === "string" && t.length > 0 ? t : null;
}

// The reflection toggle of record lives at config/evolution.yaml:
// reflection.enabled, next to the paths block the engine actually reads.
// The engine's setReflectionEnabled applies that exact file, so the UI reads
// the flag from here instead of the phantom.yaml mirror (spec 4.11 defect 1).
// A missing file or key falls back to "auto", the schema default; an
// unparseable value degrades to "auto" rather than failing the projection.
export function readReflectionEnabled(): "auto" | "always" | "never" {
	const res = readYamlFile("config/evolution.yaml");
	if (!res.ok) return "auto";
	const reflection = (res.value.reflection as Record<string, unknown> | undefined) ?? {};
	const raw = reflection.enabled;
	return raw === "always" || raw === "never" ? raw : "auto";
}

// Build the UI-facing shape from the three source files. Defaults are applied
// at this layer so partially-configured deployments (e.g. no channels.yaml)
// still render a complete form.
export function projectToUi(loaded: LoadedConfig): PhantomConfigForUi {
	const p = loaded.phantom;
	const c = loaded.channels;
	const evMeta = loaded.evolutionMeta;

	const permissions = PermissionsConfigSchema.parse(p.permissions ?? {});
	const evYaml = EvolutionUiConfigSchema.parse(p.evolution ?? {});
	// Cadence overlay in phantom-config/meta/evolution.json wins over the
	// phantom.yaml mirror at runtime; the UI surface reports the overlay
	// value so the form reflects what the running cadence actually sees.
	const cadenceOverlay =
		typeof evMeta.cadence_minutes === "number"
			? evMeta.cadence_minutes
			: typeof evMeta.cadenceMinutes === "number"
				? evMeta.cadenceMinutes
				: null;
	const depthOverlay =
		typeof evMeta.demand_trigger_depth === "number"
			? evMeta.demand_trigger_depth
			: typeof evMeta.demandTriggerDepth === "number"
				? evMeta.demandTriggerDepth
				: null;
	// reflection_enabled is NOT read from the phantom.yaml mirror: its file
	// of record is config/evolution.yaml (see readReflectionEnabled).
	const evolution = {
		reflection_enabled: readReflectionEnabled(),
		cadence_minutes: cadenceOverlay ?? evYaml.cadence_minutes,
		demand_trigger_depth: depthOverlay ?? evYaml.demand_trigger_depth,
	};

	const channels = {
		slack: { enabled: Boolean((c.slack as Record<string, unknown> | undefined)?.enabled) },
		telegram: { enabled: Boolean((c.telegram as Record<string, unknown> | undefined)?.enabled) },
		nextcloud: { enabled: Boolean((c.nextcloud as Record<string, unknown> | undefined)?.enabled) },
		email: { enabled: Boolean((c.email as Record<string, unknown> | undefined)?.enabled) },
		webhook: { enabled: Boolean((c.webhook as Record<string, unknown> | undefined)?.enabled) },
	};

	// Role rows. Unset keys project as null (inherit). An invalid value on
	// disk (e.g. a typo'd effort) degrades to null so the row renders as
	// inherit instead of breaking the whole projection.
	const rawRoles = (p.roles as Record<string, Record<string, unknown>> | undefined) ?? {};
	const projectRole = (role: string): RoleUi => {
		const r = rawRoles[role] ?? {};
		const effort = EffortSchema.safeParse(r.effort);
		return {
			model: typeof r.model === "string" && r.model.length > 0 ? r.model : null,
			effort: effort.success ? effort.data : null,
			timeout_seconds:
				typeof r.timeout_seconds === "number" && Number.isInteger(r.timeout_seconds) && r.timeout_seconds > 0
					? r.timeout_seconds
					: null,
		};
	};
	// Legacy top-level judge_model surfaces as the judge row's model when that
	// key is unset, so the operator sees it and the next save moves it into
	// roles.judge.model.
	const judge = projectRole("judge");
	const legacyJudgeModel = typeof p.judge_model === "string" ? p.judge_model : null;

	// Peer rows. Same degrade philosophy as roles: a malformed entry on disk
	// renders with safe defaults instead of breaking the projection. The
	// token is never included; only its presence and last 4 characters.
	const rawPeers = (p.peers as Record<string, unknown> | undefined) ?? {};
	const peers: PhantomConfigForUi["peers"] = {};
	for (const [peerName, rawPeer] of Object.entries(rawPeers)) {
		if (rawPeer == null || typeof rawPeer !== "object" || Array.isArray(rawPeer)) continue;
		const entry = rawPeer as Record<string, unknown>;
		const token = typeof entry.token === "string" ? entry.token : "";
		peers[peerName] = {
			url: typeof entry.url === "string" ? entry.url : "",
			description: typeof entry.description === "string" ? entry.description : "",
			enabled: entry.enabled !== false,
			transport: entry.transport === "sse" ? "sse" : "http",
			has_token: token.length > 0,
			token_hint: token.length >= 4 ? token.slice(-4) : token.length > 0 ? "****" : "",
		};
	}

	return {
		name: typeof p.name === "string" ? p.name : SCHEMA_DEFAULTS.name,
		role: typeof p.role === "string" ? p.role : "swe",
		public_url: typeof p.public_url === "string" ? p.public_url : null,
		domain: typeof p.domain === "string" ? p.domain : null,
		model: typeof p.model === "string" ? p.model : SCHEMA_DEFAULTS.model,
		roles: {
			gate: projectRole("gate"),
			reflector: projectRole("reflector"),
			judge: { ...judge, model: judge.model ?? legacyJudgeModel },
			utility: projectRole("utility"),
		},
		effort: (EffortSchema.safeParse(p.effort).success
			? p.effort
			: SCHEMA_DEFAULTS.effort) as PhantomConfigForUi["effort"],
		max_budget_usd: typeof p.max_budget_usd === "number" ? p.max_budget_usd : 0,
		timeout_minutes: typeof p.timeout_minutes === "number" ? p.timeout_minutes : 240,
		permissions,
		evolution,
		channels,
		memory: readMemoryConfig(),
		peers,
	};
}

// Structural deep equal. Arrays are atomic; plain objects recurse. Mirrors the
// settings-editor storage.ts helper so dirty detection semantics match.
function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (a == null || b == null) return a === b;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b)) return false;
		if (a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
		return true;
	}
	if (typeof a === "object" && typeof b === "object") {
		const ak = Object.keys(a as object);
		const bk = Object.keys(b as object);
		if (ak.length !== bk.length) return false;
		for (const k of ak) {
			if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
			if (!deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
		}
		return true;
	}
	return false;
}

function sectionForTopScalar(field: string): SectionKey {
	if (field === "model" || field === "effort" || field === "max_budget_usd" || field === "timeout_minutes") {
		return "model_cost";
	}
	return "identity";
}

export function applyPatch(
	current: PhantomConfigForUi,
	patch: PhantomConfigPut,
): { merged: PhantomConfigForUi; changes: AppliedChange[] } {
	const merged: PhantomConfigForUi = {
		...current,
		permissions: { ...current.permissions },
		evolution: { ...current.evolution },
		channels: {
			slack: { ...current.channels.slack },
			telegram: { ...current.channels.telegram },
			nextcloud: { ...current.channels.nextcloud },
			email: { ...current.channels.email },
			webhook: { ...current.channels.webhook },
		},
		memory: { ...current.memory },
		roles: {
			gate: { ...current.roles.gate },
			reflector: { ...current.roles.reflector },
			judge: { ...current.roles.judge },
			utility: { ...current.roles.utility },
		},
		peers: { ...current.peers },
	};
	const changes: AppliedChange[] = [];

	const topScalars = [
		"name",
		"role",
		"public_url",
		"domain",
		"model",
		"effort",
		"max_budget_usd",
		"timeout_minutes",
	] as const;
	for (const k of topScalars) {
		if (patch[k] === undefined) continue;
		const next = patch[k];
		if (deepEqual(current[k], next)) continue;
		changes.push({ section: sectionForTopScalar(k), field: k, previous: current[k], next });
		(merged as Record<string, unknown>)[k] = next;
	}

	// One change row per role key, as roles.<role>.<key>, so the audit drawer
	// shows exactly which dial on which role moved.
	if (patch.roles) {
		for (const role of ["gate", "reflector", "judge", "utility"] as const) {
			const entry = patch.roles[role];
			if (!entry) continue;
			for (const key of ["model", "effort", "timeout_seconds"] as const) {
				const val = entry[key];
				const prev = current.roles[role][key];
				if (deepEqual(prev, val)) continue;
				changes.push({ section: "model_cost", field: `roles.${role}.${key}`, previous: prev, next: val });
				(merged.roles[role] as Record<string, unknown>)[key] = val;
			}
		}
	}

	if (patch.permissions) {
		for (const key of Object.keys(patch.permissions) as Array<keyof typeof patch.permissions>) {
			const val = patch.permissions[key];
			if (val === undefined) continue;
			const prev = current.permissions[key];
			if (deepEqual(prev, val)) continue;
			changes.push({ section: "permissions", field: `permissions.${key}`, previous: prev, next: val });
			(merged.permissions as Record<string, unknown>)[key] = val;
		}
	}

	if (patch.evolution) {
		for (const key of Object.keys(patch.evolution) as Array<keyof typeof patch.evolution>) {
			const val = patch.evolution[key];
			if (val === undefined) continue;
			const prev = current.evolution[key];
			if (deepEqual(prev, val)) continue;
			changes.push({ section: "evolution", field: `evolution.${key}`, previous: prev, next: val });
			(merged.evolution as Record<string, unknown>)[key] = val;
		}
	}

	if (patch.channels) {
		for (const ch of ["slack", "telegram", "nextcloud", "email", "webhook"] as const) {
			const entry = patch.channels[ch];
			if (entry?.enabled === undefined) continue;
			const prev = current.channels[ch].enabled;
			if (prev === entry.enabled) continue;
			changes.push({
				section: "channels",
				field: `channels.${ch}.enabled`,
				previous: prev,
				next: entry.enabled,
			});
			merged.channels[ch] = { enabled: entry.enabled };
		}
	}

	if (patch.memory) {
		for (const key of Object.keys(patch.memory) as Array<keyof typeof patch.memory>) {
			const val = patch.memory[key];
			if (val === undefined) continue;
			const prev = current.memory[key];
			if (deepEqual(prev, val)) continue;
			changes.push({ section: "memory", field: `memory.${key}`, previous: prev, next: val });
			(merged.memory as Record<string, unknown>)[key] = val;
		}
	}

	// Peer rows. The change payload is the redacted UI shape (no token), so
	// the audit drawer can show whole-peer diffs safely. A token replacement
	// gets its own peers.<name>.token row with "[set]" as the next value; a
	// kept token produces no row. An empty token means "keep stored".
	if (patch.peers) {
		for (const [peerName, entry] of Object.entries(patch.peers)) {
			const prev = current.peers[peerName] ?? null;
			if (entry === null) {
				if (!prev) continue;
				changes.push({ section: "peers", field: `peers.${peerName}`, previous: prev, next: null });
				(merged.peers as Record<string, unknown>)[peerName] = undefined;
				continue;
			}
			const next: PhantomConfigForUi["peers"][string] = {
				url: entry.url ?? prev?.url ?? "",
				description: entry.description ?? prev?.description ?? "",
				enabled: entry.enabled ?? prev?.enabled ?? true,
				transport: entry.transport ?? prev?.transport ?? "http",
				has_token: Boolean(entry.token) || Boolean(prev?.has_token),
				token_hint: entry.token ? (entry.token.length >= 4 ? entry.token.slice(-4) : "****") : (prev?.token_hint ?? ""),
			};
			const tokenChanged = Boolean(entry.token) && entry.token !== "";
			if (!deepEqual(prev, { ...next, has_token: prev?.has_token ?? false })) {
				changes.push({ section: "peers", field: `peers.${peerName}`, previous: prev, next });
			}
			if (tokenChanged) {
				changes.push({
					section: "peers",
					field: `peers.${peerName}.token`,
					previous: prev?.has_token ? "[redacted]" : null,
					next: "[set]",
				});
			}
			(merged.peers as Record<string, unknown>)[peerName] = next;
		}
		// Deletes mark their key undefined (noDelete-safe); strip those before
		// the merged object meets the zod full check, which would treat an
		// undefined value as a schema violation rather than an absent key.
		merged.peers = Object.fromEntries(
			Object.entries(merged.peers).filter(([, v]) => v !== undefined),
		) as PhantomConfigForUi["peers"];
	}

	return { merged, changes };
}

// Peer names become factory keys ("peer-<name>"), yaml map keys and audit
// field paths, so constrain them to a conservative shape up front.
const PEER_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function validatePeersPatch(
	patch: PhantomConfigPut["peers"],
	current: PhantomConfigForUi["peers"],
): { ok: true } | { ok: false; field: string; error: string } {
	if (!patch) return { ok: true };
	for (const [peerName, entry] of Object.entries(patch)) {
		if (!PEER_NAME_PATTERN.test(peerName)) {
			return {
				ok: false,
				field: `peers.${peerName}`,
				error: "peer name may contain only letters, digits, dots, dashes and underscores",
			};
		}
		if (entry === null) continue;
		const isNew = !current[peerName];
		if (isNew && (!entry.url || !entry.token)) {
			return { ok: false, field: `peers.${peerName}`, error: "url and token are required for a new peer" };
		}
	}
	return { ok: true };
}

export type WritePlan = {
	phantom: Record<string, unknown>;
	channels: Record<string, unknown>;
	memory: Record<string, unknown>;
	evolutionMeta: Record<string, unknown>;
};

// Project the merged UI shape back into the on-disk file layouts. phantom.yaml
// gets identity + model + roles + cost + permissions + evolution. channels.yaml
// keeps secrets and owner ids untouched and only overwrites enabled. memory.yaml
// preserves collections + embedding dims + context.max_tokens. The cadence
// overlay mirrors the cadence fields so the running EvolutionCadence picks
// them up on the next tick.
//
// rolesPatch is the `roles` slice of the request body, passed through so the
// roles write plan only runs when the patch actually carries roles; a patch
// without it leaves both `roles` and the legacy top-level `judge_model`
// untouched. Plan, per spec 4.8: start from the role object already in the
// file (a key the page does not manage survives), write keys shown as set and
// delete keys shown as inherited (null), drop a role with no keys left, omit
// `roles` entirely when no role is left, and delete top-level `judge_model`
// because it has moved into roles.judge.model.
export function planWrites(
	previous: LoadedConfig,
	merged: PhantomConfigForUi,
	// memoryBefore may be null when the caller skipped the memory.yaml read
	// because the patch does not touch memory. The resulting plan.memory is
	// unused in that case (the caller gates the write on changes), so we
	// return a minimal object to satisfy the WritePlan shape.
	memoryBefore: Record<string, unknown> | null,
	rolesPatch?: PhantomConfigPut["roles"],
	peersPatch?: PhantomConfigPut["peers"],
): WritePlan {
	const phantom: Record<string, unknown> = { ...previous.phantom };
	phantom.name = merged.name;
	phantom.role = merged.role;
	// yaml.stringify drops undefined values, matching the behavior of a
	// deleted property without tripping the noDelete lint rule.
	phantom.public_url = merged.public_url ? merged.public_url : undefined;
	phantom.domain = merged.domain ? merged.domain : undefined;
	phantom.model = merged.model;
	phantom.effort = merged.effort;
	phantom.max_budget_usd = merged.max_budget_usd;
	phantom.timeout_minutes = merged.timeout_minutes;
	phantom.permissions = merged.permissions;
	// reflection_enabled is deliberately absent from the phantom.yaml mirror:
	// its file of record is config/evolution.yaml:reflection.enabled, which
	// the handler writes separately. Replacing the block wholesale also drops
	// any stale mirrored key left behind by older writes.
	phantom.evolution = {
		cadence_minutes: merged.evolution.cadence_minutes,
		demand_trigger_depth: merged.evolution.demand_trigger_depth,
	};

	if (rolesPatch) {
		const existingRoles = (previous.phantom.roles as Record<string, Record<string, unknown>> | undefined) ?? {};
		const nextRoles: Record<string, Record<string, unknown>> = {};
		for (const role of ["gate", "reflector", "judge", "utility"] as const) {
			const ui = merged.roles[role];
			// null marks inherit: the key must be absent from the file. Undefined
			// assignment (not delete) keeps Biome's noDelete quiet; yaml.stringify
			// drops undefined values at any depth.
			const base: Record<string, unknown> = { ...(existingRoles[role] ?? {}) };
			base.model = ui.model === null ? undefined : ui.model;
			base.effort = ui.effort === null ? undefined : ui.effort;
			base.timeout_seconds = ui.timeout_seconds === null ? undefined : ui.timeout_seconds;
			if (Object.values(base).some((v) => v !== undefined)) nextRoles[role] = base;
		}
		phantom.roles = Object.keys(nextRoles).length > 0 ? nextRoles : undefined;
		phantom.judge_model = undefined;
	}

	// Same pass-through pattern as rolesPatch: the peers write plan only runs
	// when the patch actually carries peers, so saves from other sections
	// leave the block (and every per-peer key it may hold, known or not)
	// untouched. An empty or omitted token keeps the stored credential, which
	// is why the token comes from the file here and not from the UI shape.
	if (peersPatch) {
		const existingPeers = (previous.phantom.peers as Record<string, Record<string, unknown>> | undefined) ?? {};
		// Values are `| undefined` so the delete branch below can tombstone a
		// peer; yaml.stringify drops undefined entries, so the written file
		// only ever carries real peers.
		const nextPeers: Record<string, Record<string, unknown> | undefined> = {};
		for (const [peerName, raw] of Object.entries(existingPeers)) {
			nextPeers[peerName] = { ...((raw ?? {}) as Record<string, unknown>) };
		}
		for (const [peerName, entry] of Object.entries(peersPatch)) {
			if (entry === null) {
				nextPeers[peerName] = undefined;
				continue;
			}
			const base = { ...(nextPeers[peerName] ?? {}) };
			if (entry.url !== undefined) base.url = entry.url;
			if (entry.description !== undefined) base.description = entry.description;
			if (entry.enabled !== undefined) base.enabled = entry.enabled;
			if (entry.transport !== undefined) base.transport = entry.transport;
			if (entry.token !== undefined && entry.token.length > 0) base.token = entry.token;
			nextPeers[peerName] = base;
		}
		phantom.peers = Object.values(nextPeers).some((v) => v !== undefined) ? nextPeers : undefined;
	}

	const channels: Record<string, unknown> = { ...previous.channels };
	for (const ch of ["slack", "telegram", "nextcloud", "email", "webhook"] as const) {
		const existing = (channels[ch] as Record<string, unknown> | undefined) ?? {};
		channels[ch] = { ...existing, enabled: merged.channels[ch].enabled };
	}

	const memory: Record<string, unknown> = memoryBefore ? { ...memoryBefore } : {};
	memory.qdrant = { ...((memory.qdrant as Record<string, unknown> | undefined) ?? {}), url: merged.memory.qdrant_url };
	memory.ollama = {
		...((memory.ollama as Record<string, unknown> | undefined) ?? {}),
		url: merged.memory.ollama_url,
		model: merged.memory.embedding_model,
	};
	memory.context = {
		...((memory.context as Record<string, unknown> | undefined) ?? {}),
		episode_limit: merged.memory.episode_limit,
		fact_limit: merged.memory.fact_limit,
		procedure_limit: merged.memory.procedure_limit,
	};

	const evolutionMeta: Record<string, unknown> = { ...previous.evolutionMeta };
	evolutionMeta.cadence_minutes = merged.evolution.cadence_minutes;
	evolutionMeta.demand_trigger_depth = merged.evolution.demand_trigger_depth;

	return { phantom, channels, memory, evolutionMeta };
}

function toResolvedRoleUi(config: PhantomConfig, role: HelperRole): ResolvedRoleUi {
	const resolved = resolveModelRole(config, role);
	const roleConfig = config.roles?.[role];
	return {
		model: resolved.model,
		effort: resolved.effort,
		timeout_seconds: resolved.timeoutMs === null ? null : resolved.timeoutMs / 1000,
		model_from: roleConfig?.model ? "role" : role === "judge" && config.judge_model ? "judge_model" : "main",
		effort_from: roleConfig?.effort ? "role" : "main",
	};
}

// What the page shows as "Effective" must be what the runtime resolves, so
// this reads phantom.yaml through the real loader, environment overrides
// included, then runs the same resolver the SDK call sites use. On top of the
// loader's own warnings, one page-level warning fires when PHANTOM_MODEL or
// PHANTOM_EFFORT is set: those override what this page saves.
export function computeResolved(paths: PhantomConfigPaths): { resolved: ResolvedRolesUi; warnings: string[] } {
	let config: PhantomConfig;
	try {
		config = loadConfig(paths.phantomYaml);
	} catch (err: unknown) {
		// The file parsed as YAML but fails schema validation (or is missing).
		// Fall back to schema defaults so the page still renders, and surface
		// the loader's actionable message as a warning.
		const msg = err instanceof Error ? err.message : String(err);
		config = PhantomConfigSchema.parse({ name: "phantom" });
		return {
			resolved: {
				main: { model: config.model, effort: config.effort },
				gate: toResolvedRoleUi(config, "gate"),
				reflector: toResolvedRoleUi(config, "reflector"),
				judge: toResolvedRoleUi(config, "judge"),
				utility: toResolvedRoleUi(config, "utility"),
			},
			warnings: [msg],
		};
	}

	const warnings = [...modelRoleWarnings(config)];
	if (process.env.PHANTOM_MODEL) {
		warnings.push("PHANTOM_MODEL is set in the environment; it overrides the main model this page saves.");
	}
	// loadConfig only honors valid effort values, so only warn when the
	// override would actually take effect.
	if (EffortSchema.safeParse(process.env.PHANTOM_EFFORT).success) {
		warnings.push("PHANTOM_EFFORT is set in the environment; it overrides the main effort this page saves.");
	}

	return {
		resolved: {
			main: { model: config.model, effort: config.effort },
			gate: toResolvedRoleUi(config, "gate"),
			reflector: toResolvedRoleUi(config, "reflector"),
			judge: toResolvedRoleUi(config, "judge"),
			utility: toResolvedRoleUi(config, "utility"),
		},
		warnings,
	};
}
