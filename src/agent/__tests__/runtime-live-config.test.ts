/**
 * Live config apply for AgentRuntime (spec 3.5).
 *
 * loadConfig() runs once at boot and the resulting object is shared by
 * reference with the evolution engine and every other consumer. A dashboard
 * save must therefore mutate that instance in place (applyLiveConfig) and be
 * visible to the next query() call without a restart. These tests lock in
 * the same-instance invariant and the per-query read of model, effort,
 * permissions and budget.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, test } from "bun:test";
// Keep the real SDK exports intact and only replace query(), capturing the
// options each call received so tests can assert the values the runtime read
// at use time.
import * as sdk from "@anthropic-ai/claude-agent-sdk";
import type { PhantomConfig } from "../../config/types.ts";
import { MIGRATIONS } from "../../db/schema.ts";
import type { AgentRuntime as AgentRuntimeType } from "../runtime.ts";

type StreamFactory = () => AsyncGenerator<unknown>;

let currentStream: StreamFactory = async function* () {};
let lastQueryOptions: Record<string, unknown> | null = null;

mock.module("@anthropic-ai/claude-agent-sdk", () => ({
	...sdk,
	query: (args: { options?: Record<string, unknown> }) => {
		lastQueryOptions = args.options ?? null;
		return currentStream();
	},
}));

// Imported AFTER the mock so runtime.ts binds the mocked query().
const { AgentRuntime } = require("../runtime.ts") as {
	AgentRuntime: typeof AgentRuntimeType;
};

function makeDb(): Database {
	const db = new Database(":memory:");
	for (const sql of MIGRATIONS) db.run(sql);
	return db;
}

function makeConfig(overrides?: Partial<Record<string, unknown>>): PhantomConfig {
	return {
		name: "test",
		model: "base-model",
		effort: "medium",
		provider: { type: "anthropic" },
		...overrides,
	} as unknown as PhantomConfig;
}

afterEach(() => {
	currentStream = async function* () {};
	lastQueryOptions = null;
});

function successStream(): StreamFactory {
	return async function* () {
		yield { type: "system", subtype: "init", session_id: "sdk-live-1" };
		yield {
			type: "result",
			subtype: "success",
			result: "done",
			total_cost_usd: 0,
			duration_ms: 1,
			usage: {},
			modelUsage: {},
		};
	};
}

describe("runtime live config apply", () => {
	test("applyLiveConfig keeps the runtime holding the same config instance", () => {
		const runtime = new AgentRuntime(makeConfig(), makeDb());
		const before = runtime.getPhantomConfig();

		runtime.applyLiveConfig(makeConfig({ model: "new-model", effort: "high" }));

		expect(runtime.getPhantomConfig()).toBe(before);
		expect(before.model).toBe("new-model");
		expect(before.effort).toBe("high");
	});

	test("the next query uses the new model, effort and permissions", async () => {
		currentStream = successStream();
		const runtime = new AgentRuntime(makeConfig(), makeDb());

		runtime.applyLiveConfig(
			makeConfig({
				model: "next-model",
				effort: "low",
				max_budget_usd: 5,
				permissions: { default_mode: "acceptEdits", allow: [], deny: ["Bash"] },
			}),
		);

		await runtime.handleMessage("telegram", "t-live", "hello");
		expect(lastQueryOptions).not.toBeNull();
		expect(lastQueryOptions?.model).toBe("next-model");
		expect(lastQueryOptions?.effort).toBe("low");
		expect(lastQueryOptions?.permissionMode).toBe("acceptEdits");
		expect(lastQueryOptions?.disallowedTools).toEqual(["Bash"]);
		expect(lastQueryOptions?.maxBudgetUsd).toBe(5);
	});
});
