import { describe, expect, mock, test } from "bun:test";
import * as sdk from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod/v4";
import type { PhantomConfig } from "../../config/types.ts";
import type { JudgeQueryOptions } from "../judge-query.ts";

// The option-carrying tests below need to observe what runJudgeQuery hands
// to the SDK `query()` call. The SDK subprocess is replaced with a fake
// stream (mock.module pattern from runtime-interrupt.test.ts); judge-query.ts
// is imported AFTER the mock so it binds the replaced query().

// Holder object plus accessor so TS flow analysis cannot narrow the field
// to `null` at the read points (assignments happen inside the SDK mock,
// invisible to the checker).
const captured: { invocation: { prompt: unknown; options: Record<string, unknown> } | null } = { invocation: null };
function lastInvocation(): { prompt: unknown; options: Record<string, unknown> } | null {
	return captured.invocation;
}
let streamText = "";
// When true, the fake query returns a stream that never emits and rejects
// when the abort signal fires, mirroring how the real subprocess dies on
// an AbortController abort. Used only by the timeout test.
let hangUntilAbort = false;

async function* fakeJudgeStream(): AsyncGenerator<unknown> {
	yield {
		type: "assistant",
		message: {
			usage: { input_tokens: 12, output_tokens: 6 },
			content: [{ type: "text", text: streamText }],
		},
	};
	yield {
		type: "result",
		subtype: "success",
		result: streamText,
		total_cost_usd: 0.0123,
		usage: { input_tokens: 120, output_tokens: 60 },
	};
}

function hangForeverStream(controller: AbortController): AsyncGenerator<unknown> {
	return (async function* () {
		await new Promise<never>((_resolve, reject) => {
			controller.signal.addEventListener("abort", () => reject(new Error("This operation was aborted")));
		});
		yield {};
	})();
}

mock.module("@anthropic-ai/claude-agent-sdk", () => ({
	...sdk,
	query: (invocation: { prompt: unknown; options: Record<string, unknown> }) => {
		captured.invocation = invocation;
		if (hangUntilAbort) {
			return hangForeverStream(invocation.options.abortController as AbortController);
		}
		return fakeJudgeStream();
	},
}));

// Imported AFTER the mock so judge-query.ts binds the mocked query().
const { __absorbUsageForTest, buildJudgeEnv, buildSystemPrompt, parseJsonFromResponse, runJudgeQuery } =
	require("../judge-query.ts") as {
		__absorbUsageForTest: typeof import("../judge-query.ts").__absorbUsageForTest;
		buildJudgeEnv: typeof import("../judge-query.ts").buildJudgeEnv;
		buildSystemPrompt: typeof import("../judge-query.ts").buildSystemPrompt;
		parseJsonFromResponse: typeof import("../judge-query.ts").parseJsonFromResponse;
		runJudgeQuery: typeof import("../judge-query.ts").runJudgeQuery;
	};

// parseJsonFromResponse is the shape-normalization layer for judge subprocess output.
// Models sometimes return markdown fences, leading prose, or trailing whitespace even
// when asked for raw JSON. These tests lock in the tolerance window: we accept the
// well-formed common cases and reject anything that cannot be safely parsed.

const Schema = z.object({
	verdict: z.enum(["pass", "fail"]),
	confidence: z.number().min(0).max(1),
	reasoning: z.string(),
});

describe("parseJsonFromResponse", () => {
	test("parses raw JSON object", () => {
		const text = '{"verdict":"pass","confidence":0.95,"reasoning":"Looks clean."}';
		const result = parseJsonFromResponse(text, Schema);
		expect(result.verdict).toBe("pass");
		expect(result.confidence).toBe(0.95);
	});

	test("parses JSON wrapped in markdown json code fence", () => {
		const text = '```json\n{"verdict":"fail","confidence":0.8,"reasoning":"Issue detected."}\n```';
		const result = parseJsonFromResponse(text, Schema);
		expect(result.verdict).toBe("fail");
		expect(result.reasoning).toBe("Issue detected.");
	});

	test("parses JSON wrapped in plain markdown code fence", () => {
		const text = '```\n{"verdict":"pass","confidence":1,"reasoning":"ok"}\n```';
		const result = parseJsonFromResponse(text, Schema);
		expect(result.verdict).toBe("pass");
	});

	test("handles leading/trailing whitespace", () => {
		const text = '\n\n  {"verdict":"pass","confidence":0.5,"reasoning":"fine"}  \n';
		const result = parseJsonFromResponse(text, Schema);
		expect(result.verdict).toBe("pass");
	});

	test("recovers JSON from surrounding prose via brace scan", () => {
		const text = 'Here is my analysis: {"verdict":"fail","confidence":0.72,"reasoning":"Unsafe pattern"}. Thank you.';
		const result = parseJsonFromResponse(text, Schema);
		expect(result.verdict).toBe("fail");
		expect(result.confidence).toBe(0.72);
	});

	test("throws a clear error on empty response", () => {
		expect(() => parseJsonFromResponse("", Schema)).toThrow(/empty/i);
		expect(() => parseJsonFromResponse("   \n\n  ", Schema)).toThrow(/empty/i);
	});

	test("throws on text with no JSON object at all", () => {
		expect(() => parseJsonFromResponse("I cannot comply with this request.", Schema)).toThrow(/non-JSON|invalid/i);
	});

	test("throws on malformed JSON", () => {
		const text = '{"verdict":"pass", "confidence":';
		expect(() => parseJsonFromResponse(text, Schema)).toThrow(/invalid JSON|non-JSON/i);
	});

	test("throws on JSON that violates the schema", () => {
		const text = '{"verdict":"maybe","confidence":0.9,"reasoning":"..."}';
		expect(() => parseJsonFromResponse(text, Schema)).toThrow(/schema validation/i);
	});

	test("throws on JSON missing required fields", () => {
		const text = '{"verdict":"pass"}';
		expect(() => parseJsonFromResponse(text, Schema)).toThrow(/schema validation/i);
	});

	test("throws on confidence out of range", () => {
		const text = '{"verdict":"pass","confidence":1.5,"reasoning":"over"}';
		expect(() => parseJsonFromResponse(text, Schema)).toThrow(/schema validation/i);
	});

	test("error message includes truncated response for debugging", () => {
		const text = "not json at all, just prose with no object";
		expect(() => parseJsonFromResponse(text, Schema)).toThrow(/not json/i);
	});

	test("absorbUsage accumulates tokens from assistant BetaMessage envelope", () => {
		// The SDK's assistant message carries usage nested under `message.usage`.
		const messages = [{ type: "assistant", message: { usage: { input_tokens: 1200, output_tokens: 340 } } }];
		const partial = __absorbUsageForTest(messages);
		expect(partial.inputTokens).toBe(1200);
		expect(partial.outputTokens).toBe(340);
	});

	test("absorbUsage accumulates tokens from a top-level usage-bearing message", () => {
		// Some SDK message subtypes (system, task_*) surface usage on the top-
		// level object rather than on a nested `message` field.
		const messages = [
			{ type: "system_init", usage: { input_tokens: 75, output_tokens: 0 } },
			{ type: "task_progress", usage: { input_tokens: 50, output_tokens: 10 } },
		];
		const partial = __absorbUsageForTest(messages);
		expect(partial.inputTokens).toBe(125);
		expect(partial.outputTokens).toBe(10);
	});

	test("absorbUsage tolerates a missing result frame at the end of a stream", () => {
		// This is the SIGKILL shape: an assistant message with usage followed
		// by an abrupt end of stream. The partial cost keeps whatever tokens
		// flowed through, and the upstream caller raises `JudgeSubprocessError`
		// with these numbers attached.
		const messages = [
			{ type: "assistant", message: { usage: { input_tokens: 900, output_tokens: 0 } } },
			{ type: "assistant", message: { usage: { input_tokens: 110, output_tokens: 22 } } },
			// no { type: "result" } frame
		];
		const partial = __absorbUsageForTest(messages);
		expect(partial.inputTokens).toBe(1010);
		expect(partial.outputTokens).toBe(22);
		expect(partial.costUsd).toBe(0);
	});

	test("buildSystemPrompt returns the claude_code preset envelope by default", () => {
		const prompt = buildSystemPrompt("evaluate this", false);
		expect(typeof prompt).toBe("object");
		if (typeof prompt === "object") {
			expect(prompt.type).toBe("preset");
			expect(prompt.preset).toBe("claude_code");
			expect(prompt.append).toBe("evaluate this");
		}
	});

	test("buildSystemPrompt returns a plain string when omitPreset is true", () => {
		// This is the C3 fix shape: the SDK accepts a plain-string systemPrompt
		// per its docstring ("Use a custom system prompt") and that path skips
		// the preset's base prompt and full tool catalog. The gate is the only
		// caller that flips this on, because it is a pure pass/skip evaluation
		// with no tool use. Other judges keep the preset.
		const prompt = buildSystemPrompt("evaluate this", true);
		expect(typeof prompt).toBe("string");
		expect(prompt).toBe("evaluate this");
	});

	test("parses nested structures", () => {
		const Nested = z.object({
			flags: z.array(z.object({ category: z.string(), severity: z.enum(["critical", "warning", "info"]) })),
			verdict: z.enum(["pass", "fail"]),
		});
		const text = '```json\n{"flags":[{"category":"safety","severity":"critical"}],"verdict":"fail"}\n```';
		const result = parseJsonFromResponse(text, Nested);
		expect(result.flags).toHaveLength(1);
		expect(result.flags[0].severity).toBe("critical");
		expect(result.verdict).toBe("fail");
	});
});

describe("runJudgeQuery role plumbing", () => {
	const GateSchema = z.object({ evolve: z.boolean(), reason: z.string() });

	function makeConfig(extra: Record<string, unknown> = {}): PhantomConfig {
		return {
			name: "test",
			model: "main-model-x",
			effort: "high",
			provider: { type: "anthropic" },
			...extra,
		} as unknown as PhantomConfig;
	}

	test("helper role without a roles block falls back to the top-level model and effort", async () => {
		captured.invocation = null;
		streamText = '{"evolve":true,"reason":"learning"}';
		const result = await runJudgeQuery(makeConfig(), {
			role: "gate",
			systemPrompt: "judge system prompt",
			userMessage: "evaluate this session",
			schema: GateSchema,
			omitPreset: true,
		});
		expect(lastInvocation()?.options.model).toBe("main-model-x");
		expect(lastInvocation()?.options.effort).toBe("high");
		expect(result.model).toBe("main-model-x");
		expect(result.effort).toBe("high");
		expect(result.data.evolve).toBe(true);
		expect(result.costUsd).toBeCloseTo(0.0123, 6);
	});

	test("role override in the roles block wins for that role only", async () => {
		captured.invocation = null;
		streamText = '{"evolve":false,"reason":"routine"}';
		const config = makeConfig({ roles: { judge: { model: "judge-model-x", effort: "low" } } });
		const judgeResult = await runJudgeQuery(config, {
			role: "judge",
			systemPrompt: "s",
			userMessage: "u",
			schema: GateSchema,
		});
		expect(lastInvocation()?.options.model).toBe("judge-model-x");
		expect(lastInvocation()?.options.effort).toBe("low");
		expect(judgeResult.effort).toBe("low");

		captured.invocation = null;
		const gateResult = await runJudgeQuery(config, {
			role: "gate",
			systemPrompt: "s",
			userMessage: "u",
			schema: GateSchema,
		});
		expect(lastInvocation()?.options.model).toBe("main-model-x");
		expect(gateResult.model).toBe("main-model-x");
	});

	test("legacy judge_model serves the judge role when no roles.judge.model is set", async () => {
		captured.invocation = null;
		streamText = '{"evolve":true,"reason":"x"}';
		await runJudgeQuery(makeConfig({ judge_model: "legacy-judge-x" }), {
			role: "judge",
			systemPrompt: "s",
			userMessage: "u",
			schema: GateSchema,
		});
		expect(lastInvocation()?.options.model).toBe("legacy-judge-x");
	});

	test("role option is not confused by a stale model field on the caller side", async () => {
		// JudgeQueryOptions no longer carries model/maxTokens; the resolver is
		// the only path from config to the SDK's model option.
		captured.invocation = null;
		streamText = '{"evolve":true,"reason":"x"}';
		const options: JudgeQueryOptions<z.infer<typeof GateSchema>> = {
			role: "utility",
			systemPrompt: "s",
			userMessage: "u",
			schema: GateSchema,
			omitPreset: true,
		};
		await runJudgeQuery(makeConfig(), options);
		expect(lastInvocation()?.options.model).toBe("main-model-x");
		expect("model" in options).toBe(false);
		expect("maxTokens" in options).toBe(false);
	});

	test("judge subprocess is sandboxed: no tools, no settings, scratch cwd", async () => {
		captured.invocation = null;
		streamText = '{"evolve":true,"reason":"x"}';
		await runJudgeQuery(makeConfig(), {
			role: "gate",
			systemPrompt: "s",
			userMessage: "u",
			schema: GateSchema,
		});
		const opts = lastInvocation()?.options as Record<string, unknown>;
		expect(opts.settingSources).toEqual([]);
		expect(opts.tools).toEqual([]);
		expect(String(opts.cwd)).toMatch(/phantom-judge$/);
	});

	test("role timeout aborts the judge call with JudgeSubprocessError", async () => {
		captured.invocation = null;
		hangUntilAbort = true;
		try {
			const config = makeConfig({ roles: { utility: { timeout_seconds: 1 } } });
			await expect(
				runJudgeQuery(config, {
					role: "utility",
					systemPrompt: "s",
					userMessage: "u",
					schema: GateSchema,
					omitPreset: true,
				}),
			).rejects.toThrow(/judge \(utility\) timed out after 1s/);
		} finally {
			hangUntilAbort = false;
		}
	});
});

describe("buildJudgeEnv", () => {
	function makeEnvConfig(): PhantomConfig {
		return {
			name: "test",
			model: "m",
			effort: "high",
			provider: { type: "anthropic" },
		} as unknown as PhantomConfig;
	}

	function withEnv(vars: Record<string, string>, fn: () => void): void {
		const saved: Record<string, string | undefined> = {};
		for (const [k, v] of Object.entries(vars)) {
			saved[k] = process.env[k];
			process.env[k] = v;
		}
		try {
			fn();
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	}

	test("passes only CLI needs, proxy/TLS passthroughs, and provider env", () => {
		withEnv(
			{
				PATH: "/bin",
				HOME: "/home/x",
				HTTPS_PROXY: "http://proxy:3128",
				SLACK_BOT_TOKEN: "xoxb-not-a-real-token",
				PHANTOM_TEST_SECRET: "s3cret",
			},
			() => {
				const env = buildJudgeEnv(makeEnvConfig());
				expect(env.PATH).toBe("/bin");
				expect(env.HOME).toBe("/home/x");
				expect(env.HTTPS_PROXY).toBe("http://proxy:3128");
				expect("SLACK_BOT_TOKEN" in env).toBe(false);
				expect("PHANTOM_TEST_SECRET" in env).toBe(false);
			},
		);
	});

	test("provider env overlays the passthrough set", () => {
		withEnv({ ANTHROPIC_API_KEY: "provider-token" }, () => {
			const env = buildJudgeEnv(makeEnvConfig());
			expect(env.ANTHROPIC_AUTH_TOKEN).toBe("provider-token");
			expect(env.ANTHROPIC_API_KEY).toBe("provider-token");
		});
	});

	test("PHANTOM_JUDGE_INHERIT_ENV=1 restores the full environment", () => {
		withEnv({ PHANTOM_JUDGE_INHERIT_ENV: "1", PHANTOM_TEST_SECRET: "s3cret" }, () => {
			const env = buildJudgeEnv(makeEnvConfig());
			expect(env.PHANTOM_TEST_SECRET).toBe("s3cret");
		});
	});
});
