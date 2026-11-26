import { describe, expect, mock, test } from "bun:test";
import type { JudgeQueryOptions } from "../../agent/judge-query.ts";
import type { AgentRuntime } from "../../agent/runtime.ts";

// Auto-rename is a utility-role judge call: the model comes from the roles
// block (utility) via the resolver, never from a hardcoded literal. These
// tests pin the call shape so a refactor cannot silently reintroduce a
// model option or drop the role.

type AnyData = Record<string, unknown>;

function makeRuntime(handler: (opts: JudgeQueryOptions<AnyData>) => Promise<unknown>): {
	runtime: AgentRuntime;
	judgeQuery: ReturnType<typeof mock>;
} {
	const judgeQuery = mock(handler);
	return { runtime: { judgeQuery } as unknown as AgentRuntime, judgeQuery };
}

const successBody = {
	verdict: "pass" as const,
	confidence: 1,
	reasoning: "",
	data: { title: "Debug flaky deploy" },
	model: "any-model",
	effort: "low",
	inputTokens: 50,
	outputTokens: 10,
	costUsd: 0.001,
	durationMs: 200,
};

describe("autoRenameSession", () => {
	test("passes role=utility to judgeQuery and stores the returned title", async () => {
		const { autoRenameSession } = await import("../auto-rename.ts");
		const store = { setAutoTitle: mock((_id: string, _title: string) => {}) };
		const { runtime, judgeQuery } = makeRuntime(async () => successBody);
		await autoRenameSession(runtime, store as unknown as never, "sess-1", "fix the deploy", "done");
		expect(judgeQuery).toHaveBeenCalledTimes(1);
		const opts = judgeQuery.mock.calls[0][0] as JudgeQueryOptions<AnyData>;
		expect(opts.role).toBe("utility");
		expect(opts.omitPreset).toBe(true);
		expect("model" in opts).toBe(false);
		expect(store.setAutoTitle).toHaveBeenCalledWith("sess-1", "Debug flaky deploy");
	});

	test("judge failure is swallowed, not thrown", async () => {
		const { autoRenameSession } = await import("../auto-rename.ts");
		const store = { setAutoTitle: mock((_id: string, _title: string) => {}) };
		const { runtime } = makeRuntime(async () => {
			throw new Error("provider timeout");
		});
		await autoRenameSession(runtime, store as unknown as never, "sess-2", "hi", "hello");
		expect(store.setAutoTitle).not.toHaveBeenCalled();
	});
});
