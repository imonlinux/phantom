import { describe, expect, test } from "bun:test";
import {
	describeModelRoles,
	isModelRole,
	modelRoleWarnings,
	resolveAllModelRoles,
	resolveModelRole,
} from "../model-roles.ts";
import { PhantomConfigSchema } from "../schemas.ts";

function makeConfig(overrides: Record<string, unknown> = {}): ReturnType<typeof PhantomConfigSchema.parse> {
	return PhantomConfigSchema.parse({ name: "test-phantom", ...overrides });
}

describe("resolveModelRole", () => {
	test("with no roles block, every role inherits the top-level model and effort", () => {
		const config = makeConfig({ model: "glm-5.3-flash", effort: "max" });

		const main = resolveModelRole(config, "main");
		expect(main).toEqual({ role: "main", model: "glm-5.3-flash", effort: "max", timeoutMs: null });

		for (const role of ["gate", "reflector", "judge", "utility"] as const) {
			const resolved = resolveModelRole(config, role);
			expect(resolved.model).toBe("glm-5.3-flash");
			expect(resolved.effort).toBe("max");
		}
	});

	test("default timeouts apply per role when the roles block omits timeout_seconds", () => {
		const config = makeConfig();

		expect(resolveModelRole(config, "gate").timeoutMs).toBe(120_000);
		expect(resolveModelRole(config, "reflector").timeoutMs).toBe(900_000);
		expect(resolveModelRole(config, "judge").timeoutMs).toBe(180_000);
		expect(resolveModelRole(config, "utility").timeoutMs).toBe(120_000);
		expect(resolveModelRole(config, "main").timeoutMs).toBeNull();
	});

	test("a role override beats inheritance and applies to that role only", () => {
		const config = makeConfig({
			model: "glm-5.3-flash",
			effort: "max",
			roles: { gate: { effort: "low", timeout_seconds: 60 } },
		});

		const gate = resolveModelRole(config, "gate");
		expect(gate.model).toBe("glm-5.3-flash");
		expect(gate.effort).toBe("low");
		expect(gate.timeoutMs).toBe(60_000);

		expect(resolveModelRole(config, "reflector").effort).toBe("max");
		expect(resolveModelRole(config, "reflector").timeoutMs).toBe(900_000);
	});

	test("a role model override applies without touching the main agent", () => {
		const config = makeConfig({
			model: "glm-5.3-flash",
			roles: { utility: { model: "glm-4.7-flash" } },
		});

		expect(resolveModelRole(config, "utility").model).toBe("glm-4.7-flash");
		expect(resolveModelRole(config, "main").model).toBe("glm-5.3-flash");
	});

	test("legacy judge_model serves as the judge role model when roles.judge.model is unset", () => {
		const config = makeConfig({
			model: "glm-5.3-flash",
			judge_model: "claude-sonnet-4-6",
			roles: { judge: { effort: "medium" } },
		});

		const judge = resolveModelRole(config, "judge");
		expect(judge.model).toBe("claude-sonnet-4-6");
		expect(judge.effort).toBe("medium");

		expect(resolveModelRole(config, "gate").model).toBe("glm-5.3-flash");
	});

	test("roles.judge.model beats the legacy judge_model", () => {
		const config = makeConfig({
			judge_model: "claude-sonnet-4-6",
			roles: { judge: { model: "glm-4.7-flash" } },
		});

		expect(resolveModelRole(config, "judge").model).toBe("glm-4.7-flash");
	});
});

describe("resolveAllModelRoles and describeModelRoles", () => {
	test("resolveAllModelRoles returns all five roles in order", () => {
		const config = makeConfig({ model: "glm-5.3-flash", effort: "high" });
		const all = resolveAllModelRoles(config);

		expect(all.map((r) => r.role)).toEqual(["main", "gate", "reflector", "judge", "utility"]);
	});

	test("describeModelRoles formats main without a timeout and helpers with one", () => {
		const config = makeConfig({
			model: "glm-5.3-flash",
			effort: "max",
			roles: {
				gate: { effort: "low", timeout_seconds: 120 },
				reflector: { effort: "high", timeout_seconds: 900 },
				judge: { effort: "medium", timeout_seconds: 180 },
				utility: { effort: "low", timeout_seconds: 120 },
			},
		});

		expect(describeModelRoles(config)).toEqual([
			"main=glm-5.3-flash/max",
			"gate=glm-5.3-flash/low/120s",
			"reflector=glm-5.3-flash/high/900s",
			"judge=glm-5.3-flash/medium/180s",
			"utility=glm-5.3-flash/low/120s",
		]);
	});
});

describe("modelRoleWarnings", () => {
	test("no warnings for a clean non-Anthropic config", () => {
		const config = makeConfig({
			model: "glm-5.3-flash",
			provider: { type: "zai" },
		});

		expect(modelRoleWarnings(config)).toEqual([]);
	});

	test("warns per role when a Claude id resolves on a non-Anthropic provider", () => {
		const config = makeConfig({
			model: "claude-opus-4-7",
			provider: { type: "zai" },
		});

		const warnings = modelRoleWarnings(config);
		expect(warnings.filter((w) => w.startsWith("WARNING:"))).toHaveLength(5);
		expect(warnings[0]).toContain("role main");
		expect(warnings[0]).toContain("provider.type is zai");
	});

	test("does not warn about Claude ids on the Anthropic provider", () => {
		const config = makeConfig({ model: "claude-opus-4-7" });

		expect(modelRoleWarnings(config)).toEqual([]);
	});

	test("warns when legacy judge_model is serving as the judge model", () => {
		const config = makeConfig({ judge_model: "claude-sonnet-4-6" });

		const warnings = modelRoleWarnings(config);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("judge_model is deprecated");
		expect(warnings[0]).toContain("serving as the judge role model");
	});

	test("warns that judge_model is ignored once roles.judge.model is set", () => {
		const config = makeConfig({
			judge_model: "claude-sonnet-4-6",
			roles: { judge: { model: "glm-4.7-flash" } },
		});

		const warnings = modelRoleWarnings(config);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("ignored");
	});

	test("model_mappings on a non-Anthropic provider produces a NOTE, not a WARNING", () => {
		const config = makeConfig({
			model: "glm-5.3-flash",
			provider: { type: "zai", model_mappings: { opus: "glm-5.3-flash" } },
		});

		const warnings = modelRoleWarnings(config);
		expect(warnings).toHaveLength(1);
		expect(warnings[0].startsWith("NOTE:")).toBe(true);
		expect(warnings[0]).toContain("model_mappings");
	});

	test("model_mappings on Anthropic produces no warning", () => {
		const config = makeConfig({
			provider: { type: "anthropic", model_mappings: { opus: "claude-opus-4-7" } },
		});

		expect(modelRoleWarnings(config)).toEqual([]);
	});
});

describe("isModelRole", () => {
	test("accepts the five role names and rejects everything else", () => {
		for (const role of ["main", "gate", "reflector", "judge", "utility"]) {
			expect(isModelRole(role)).toBe(true);
		}
		expect(isModelRole("Gate")).toBe(false);
		expect(isModelRole("helper")).toBe(false);
	});
});
