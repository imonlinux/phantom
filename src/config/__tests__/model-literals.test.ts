import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// Guard against hardcoded Claude model ids in Phantom's own call paths.
// Model selection must come from phantom.yaml through the role resolver
// (src/config/model-roles.ts). A literal like "claude-sonnet-4-6" in
// source silently pins a helper to one vendor's naming and defeats the
// roles block.
//
// Pattern and allowlist come from the model-roles spec, section 6. The
// three permanent allowlist entries have structural reasons to mention
// a Claude id: thinking-config.ts branches on Claude families,
// schemas.ts carries the Anthropic-default model, cli/init.ts prompts
// the operator for a model id.
//
// Temporary entries below are files that still carry literals the
// rollout deletes or re-sources in a later step. Each names its removal
// step; when that step lands, remove the entry.

const PATTERN = /claude-(haiku|sonnet|opus|fable|mythos)-\d/;

const PERMANENT_ALLOWLIST = new Set(["src/agent/thinking-config.ts", "src/config/schemas.ts", "src/cli/init.ts"]);

// Temporary until step 3 deletes judge-models.ts and renames
// parse-with-sonnet.ts (literal dropped), and step 7 sources the
// phantom-config-storage.ts defaults from the schema.
const TEMPORARY_ALLOWLIST = new Set([
	"src/evolution/judge-models.ts",
	"src/scheduler/parse-with-sonnet.ts",
	"src/ui/api/phantom-config-storage.ts",
]);

function walkTsFiles(dir: string, srcRoot: string): string[] {
	const entries: string[] = [];
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) {
			if (name === "__tests__" || name === "node_modules") continue;
			entries.push(...walkTsFiles(full, srcRoot));
			continue;
		}
		if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
			entries.push(full);
		}
	}
	return entries;
}

describe("no hardcoded Claude model ids outside the allowlist", () => {
	test("src carries no claude-* literals beyond the allowlisted files", () => {
		const srcRoot = join(import.meta.dir, "../..");
		const files = walkTsFiles(srcRoot, srcRoot);
		expect(files.length).toBeGreaterThan(50);

		const offenders: string[] = [];
		for (const file of files) {
			const rel = `src/${file.slice(srcRoot.length + 1)}`;
			if (PERMANENT_ALLOWLIST.has(rel) || TEMPORARY_ALLOWLIST.has(rel)) continue;
			const text = readFileSync(file, "utf-8");
			if (PATTERN.test(text)) {
				offenders.push(rel);
			}
		}

		expect(offenders).toEqual([]);
	});
});
