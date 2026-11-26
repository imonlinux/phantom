import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { PeerManager, buildPeerFactories, checkPeerHealth } from "../peers.ts";

describe("PeerManager", () => {
	test("starts with zero peers", () => {
		const manager = new PeerManager();
		expect(manager.count()).toBe(0);
	});

	test("addPeer adds a peer", () => {
		const manager = new PeerManager();
		manager.addPeer("swe-phantom", {
			url: "https://swe.ghostwright.dev/mcp",
			token: "test-token",
			description: "SWE Phantom",
			enabled: true,
		});

		expect(manager.count()).toBe(1);
		expect(manager.has("swe-phantom")).toBe(true);
	});

	test("removePeer removes a peer", () => {
		const manager = new PeerManager();
		manager.addPeer("temp", {
			url: "https://temp.dev/mcp",
			token: "token",
			enabled: true,
		});
		expect(manager.removePeer("temp")).toBe(true);
		expect(manager.has("temp")).toBe(false);
		expect(manager.count()).toBe(0);
	});

	test("removePeer returns false for unknown peer", () => {
		const manager = new PeerManager();
		expect(manager.removePeer("nonexistent")).toBe(false);
	});

	test("getAllPeers returns peer info", () => {
		const manager = new PeerManager();
		manager.addPeer("swe", {
			url: "https://swe.dev/mcp",
			token: "token-swe",
			description: "SWE",
			enabled: true,
		});
		manager.addPeer("data", {
			url: "https://data.dev/mcp",
			token: "token-data",
			description: "Data",
			enabled: true,
		});

		const peers = manager.getAllPeers();
		expect(peers).toHaveLength(2);
		expect(peers[0].name).toBe("swe");
		expect(peers[1].name).toBe("data");
	});

	test("getMcpServerConfigs returns proper config format", () => {
		const manager = new PeerManager();
		manager.addPeer("swe", {
			url: "https://swe.dev/mcp",
			token: "my-secret-token",
			description: "SWE",
			enabled: true,
		});

		const configs = manager.getMcpServerConfigs();
		expect(configs.swe).toBeDefined();
		expect(configs.swe?.type).toBe("http");
		expect(configs.swe?.url).toBe("https://swe.dev/mcp");
		expect(configs.swe?.headers.Authorization).toBe("Bearer my-secret-token");
	});

	test("getMcpServerConfigs emits sse transport when configured", () => {
		const manager = new PeerManager();
		manager.addPeer("legacy", {
			url: "https://legacy.dev/sse",
			token: "token",
			enabled: true,
			transport: "sse",
		});

		const configs = manager.getMcpServerConfigs();
		expect(configs.legacy?.type).toBe("sse");
		expect(configs.legacy?.url).toBe("https://legacy.dev/sse");
	});

	test("getMcpServerConfigs skips disabled peers", () => {
		const manager = new PeerManager();
		manager.addPeer("enabled", {
			url: "https://enabled.dev/mcp",
			token: "token",
			enabled: true,
		});
		manager.addPeer("disabled", {
			url: "https://disabled.dev/mcp",
			token: "token",
			enabled: false,
		});

		const configs = manager.getMcpServerConfigs();
		expect(Object.keys(configs)).toHaveLength(1);
		expect(configs.enabled).toBeDefined();
		expect(configs.disabled).toBeUndefined();
	});

	test("getPeer returns config for known peer", () => {
		const manager = new PeerManager();
		manager.addPeer("known", {
			url: "https://known.dev/mcp",
			token: "known-token",
			description: "Known peer",
			enabled: true,
		});

		const config = manager.getPeer("known");
		expect(config).toBeDefined();
		expect(config?.url).toBe("https://known.dev/mcp");
	});

	test("getPeer returns undefined for unknown peer", () => {
		const manager = new PeerManager();
		expect(manager.getPeer("unknown")).toBeUndefined();
	});

	test("loadFromConfig loads peers from YAML file", () => {
		const tmpDir = join(import.meta.dir, "tmp-peers-config-test");
		if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true });

		const configPath = join(tmpDir, "phantom.yaml");
		writeFileSync(
			configPath,
			stringify({
				name: "test",
				port: 3100,
				role: "swe",
				model: "claude-opus-4-6",
				peers: {
					"swe-peer": {
						url: "https://swe.dev/mcp",
						token: "swe-token",
						description: "SWE peer",
						enabled: true,
					},
					"disabled-peer": {
						url: "https://disabled.dev/mcp",
						token: "token",
						enabled: false,
					},
				},
			}),
		);

		const manager = new PeerManager();
		manager.loadFromConfig(configPath);

		// Only the enabled peer should be loaded
		expect(manager.count()).toBe(1);
		expect(manager.has("swe-peer")).toBe(true);
		expect(manager.has("disabled-peer")).toBe(false);

		if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true });
	});

	test("reloadFromConfig replaces the peer set", () => {
		const tmpDir = join(import.meta.dir, "tmp-peers-reload-test");
		if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true });

		const configPath = join(tmpDir, "phantom.yaml");
		writeFileSync(
			configPath,
			stringify({
				name: "test",
				port: 3100,
				role: "swe",
				model: "claude-opus-4-6",
				peers: {
					first: { url: "https://first.dev/mcp", token: "t1", enabled: true },
				},
			}),
		);

		const manager = new PeerManager();
		manager.loadFromConfig(configPath);
		expect(manager.has("first")).toBe(true);

		writeFileSync(
			configPath,
			stringify({
				name: "test",
				port: 3100,
				role: "swe",
				model: "claude-opus-4-6",
				peers: {
					second: { url: "https://second.dev/mcp", token: "t2", enabled: true },
				},
			}),
		);

		manager.reloadFromConfig(configPath);
		expect(manager.has("first")).toBe(false);
		expect(manager.has("second")).toBe(true);

		// A config without a peers block clears the set entirely.
		writeFileSync(configPath, stringify({ name: "test", port: 3100 }));
		manager.reloadFromConfig(configPath);
		expect(manager.count()).toBe(0);

		if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true });
	});

	test("loadFromConfig keeps the transport field", () => {
		const tmpDir = join(import.meta.dir, "tmp-peers-transport-test");
		if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true });

		const configPath = join(tmpDir, "phantom.yaml");
		writeFileSync(
			configPath,
			stringify({
				name: "test",
				port: 3100,
				role: "swe",
				model: "claude-opus-4-6",
				peers: {
					stream: { url: "https://stream.dev/mcp", token: "t", enabled: true },
					legacy: { url: "https://legacy.dev/sse", token: "t", enabled: true, transport: "sse" },
				},
			}),
		);

		const manager = new PeerManager();
		manager.loadFromConfig(configPath);
		expect(manager.getPeer("stream")?.transport).toBe("http");
		expect(manager.getPeer("legacy")?.transport).toBe("sse");

		if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true });
	});

	test("loadFromConfig handles missing file gracefully", () => {
		const manager = new PeerManager();
		manager.loadFromConfig("/nonexistent/phantom.yaml");
		expect(manager.count()).toBe(0);
	});

	test("addPeer validates URL", () => {
		const manager = new PeerManager();
		expect(() =>
			manager.addPeer("bad", {
				url: "not-a-url",
				token: "token",
				enabled: true,
			}),
		).toThrow();
	});
});

describe("buildPeerFactories", () => {
	test("one factory per enabled peer under the peer- namespace", () => {
		const manager = new PeerManager();
		manager.addPeer("irs-taxpayer", { url: "http://irs:3000/sse", token: "t", enabled: true, transport: "sse" });
		manager.addPeer("data", { url: "http://data:3000/mcp", token: "t", enabled: true });

		const factories = buildPeerFactories(manager);
		expect(Object.keys(factories).sort()).toEqual(["peer-data", "peer-irs-taxpayer"]);

		const irs = factories["peer-irs-taxpayer"]();
		expect(irs.type).toBe("sse");
		expect(irs.url).toBe("http://irs:3000/sse");
		expect(irs.headers.Authorization).toBe("Bearer t");
	});

	test("factories read the manager live so edits apply on next call", () => {
		const manager = new PeerManager();
		manager.addPeer("p", { url: "http://old:3000/mcp", token: "old", enabled: true });

		const factories = buildPeerFactories(manager);
		manager.addPeer("p", { url: "http://new:3000/mcp", token: "new", enabled: true });

		const config = factories["peer-p"]();
		expect(config.url).toBe("http://new:3000/mcp");
		expect(config.headers.Authorization).toBe("Bearer new");
	});
});

describe("checkPeerHealth", () => {
	test("returns unhealthy for unreachable peer", async () => {
		const result = await checkPeerHealth(
			"unreachable",
			{
				url: "https://localhost:59999/mcp",
				token: "token",
				enabled: true,
			},
			1000,
		);

		expect(result.name).toBe("unreachable");
		expect(result.healthy).toBe(false);
		expect(result.error).toBeDefined();
	});
});
