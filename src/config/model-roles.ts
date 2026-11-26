import type { EffortLevel } from "./schemas.ts";
import type { PhantomConfig } from "./types.ts";

// Single source of truth for which model, effort and timeout every
// SDK call site uses. Config plumbing only: nothing here classifies
// input or makes decisions, it just resolves the five roles (main,
// gate, reflector, judge, utility) from phantom.yaml.
//
// Resolution order per role:
//   model:  roles.<role>.model, then judge_model (judge role only),
//           then top-level model
//   effort: roles.<role>.effort, then top-level effort
//   timeout: roles.<role>.timeout_seconds, then the per-role default

export type ModelRole = "main" | "gate" | "reflector" | "judge" | "utility";
export type HelperRole = Exclude<ModelRole, "main">;

const HELPER_ROLES: readonly HelperRole[] = ["gate", "reflector", "judge", "utility"];

const ALL_ROLES: readonly ModelRole[] = ["main", ...HELPER_ROLES];

export function isModelRole(value: string): value is ModelRole {
	return value === "main" || (HELPER_ROLES as readonly string[]).includes(value);
}

/** Wall-clock default for one helper subprocess run. The main agent has none; the session timeout applies. */
const DEFAULT_ROLE_TIMEOUT_MS: Record<HelperRole, number> = {
	gate: 120_000,
	reflector: 900_000,
	judge: 180_000,
	utility: 120_000,
};

export type ResolvedModel = {
	role: ModelRole;
	model: string;
	effort: EffortLevel;
	/** Wall-clock limit for one subprocess run. Null for the main agent. */
	timeoutMs: number | null;
};

export function resolveModelRole(config: PhantomConfig, role: ModelRole): ResolvedModel {
	if (role === "main") {
		return { role, model: config.model, effort: config.effort, timeoutMs: null };
	}

	const roleConfig = config.roles?.[role];
	const model = roleConfig?.model ?? (role === "judge" ? config.judge_model : undefined) ?? config.model;
	const effort = roleConfig?.effort ?? config.effort;
	const timeoutMs =
		roleConfig?.timeout_seconds !== undefined ? roleConfig.timeout_seconds * 1000 : DEFAULT_ROLE_TIMEOUT_MS[role];

	return { role, model, effort, timeoutMs };
}

export function resolveAllModelRoles(config: PhantomConfig): ResolvedModel[] {
	return ALL_ROLES.map((role) => resolveModelRole(config, role));
}

/** One string per role, for the boot log. */
export function describeModelRoles(config: PhantomConfig): string[] {
	return resolveAllModelRoles(config).map((resolved) => {
		if (resolved.timeoutMs === null) {
			return `${resolved.role}=${resolved.model}/${resolved.effort}`;
		}
		return `${resolved.role}=${resolved.model}/${resolved.effort}/${resolved.timeoutMs / 1000}s`;
	});
}

/**
 * One sentence per problem, for the boot log. Empty when there is
 * nothing to say. Claude ids on a non-Anthropic provider and the
 * deprecated judge_model get WARNING; model_mappings on a
 * non-Anthropic provider is informational and gets NOTE.
 */
export function modelRoleWarnings(config: PhantomConfig): string[] {
	const warnings: string[] = [];
	const providerType = config.provider.type;

	for (const resolved of resolveAllModelRoles(config)) {
		if (resolved.model.startsWith("claude-") && providerType !== "anthropic") {
			warnings.push(
				`WARNING: role ${resolved.role} resolves to model ${resolved.model}, which looks like a Claude id, while provider.type is ${providerType}. The id is passed through unchanged; set roles.${resolved.role}.model to the provider's own model id if this is not intended.`,
			);
		}
	}

	if (config.judge_model) {
		if (config.roles?.judge?.model) {
			warnings.push(
				"WARNING: judge_model is deprecated and ignored because roles.judge.model is set. Remove judge_model from the config.",
			);
		} else {
			warnings.push(
				"WARNING: judge_model is deprecated. It is serving as the judge role model because roles.judge.model is unset. Set roles.judge.model to the same value, then remove judge_model.",
			);
		}
	}

	if (config.provider.model_mappings && providerType !== "anthropic") {
		warnings.push(
			`NOTE: provider.model_mappings is set while provider.type is ${providerType}. The mappings only rename the CLI's alias names (opus/sonnet/haiku) used in subagent frontmatter; Phantom's own model choices pass through unchanged.`,
		);
	}

	return warnings;
}
