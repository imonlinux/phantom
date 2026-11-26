import { z } from "zod";
import { ProviderSchema } from "./providers.ts";

export const EffortSchema = z.enum(["low", "medium", "high", "max"]);

export type EffortLevel = z.infer<typeof EffortSchema>;

// Per-role overrides for the helper subprocesses (gate, reflector, judge,
// utility). Any key left out inherits from the top-level model and effort;
// timeout_seconds falls back to the per-role default in model-roles.ts.
// Strict on purpose: a typo like `effrot:` must fail config load, not
// silently fall back to defaults.
export const RoleConfigSchema = z
	.object({
		model: z.string().min(1).optional(),
		effort: EffortSchema.optional(),
		timeout_seconds: z.number().int().positive().optional(),
	})
	.strict();

export const ModelRolesSchema = z
	.object({
		gate: RoleConfigSchema.optional(),
		reflector: RoleConfigSchema.optional(),
		judge: RoleConfigSchema.optional(),
		utility: RoleConfigSchema.optional(),
	})
	.strict();

export const PeerConfigSchema = z.object({
	url: z.string().url(),
	token: z.string().min(1),
	description: z.string().optional(),
	enabled: z.boolean().default(true),
	// MCP transport of the peer endpoint ("http" = streamable, "sse" = legacy
	// HTTP+SSE). Mirrors src/mcp/peers.ts; this copy matters because
	// loadConfig() parses peers before PeerManager.addPeer sees them, and a
	// schema without the field would silently strip it here.
	transport: z.enum(["http", "sse"]).default("http"),
});

// Operator-tunable permissions. Moved out of ~/.claude/settings.json in v0.20
// PR 6 so the dashboard Settings page is the single authoritative surface for
// tool access control. The runtime applies these at query time via the Agent
// SDK subprocess; nothing else reads them. Keep the enum trimmed to the three
// modes that actually match a real operator intent (default / acceptEdits /
// bypassPermissions). SDK-level modes like `plan` and `dontAsk` stayed off the
// dashboard because nobody has ever asked for them.
export const PermissionsConfigSchema = z
	.object({
		default_mode: z.enum(["default", "acceptEdits", "bypassPermissions"]).default("bypassPermissions"),
		allow: z.array(z.string().min(1)).default([]),
		deny: z.array(z.string().min(1)).default([]),
	})
	.default({});

// Operator-tunable evolution cadence. This is the UI projection shape: the
// reflection enum's file of record is `config/evolution.yaml:reflection.enabled`
// and the two other knobs mirror the runtime overlay at
// `phantom-config/meta/evolution.json`. The phantom-config endpoint writes
// those files and the live applier (setReflectionEnabled / setCadenceConfig)
// pushes new values into the running engine and cadence without a restart.
export const EvolutionUiConfigSchema = z
	.object({
		reflection_enabled: z.enum(["auto", "always", "never"]).default("auto"),
		cadence_minutes: z.number().int().min(1).max(10080).default(180),
		demand_trigger_depth: z.number().int().min(1).max(1000).default(5),
	})
	.default({});

export const PhantomConfigSchema = z.object({
	// name feeds the email from-address local-part, subject line, HTML body,
	// PWA manifest, browser title, and Slack display name. Restrict to a
	// conservative charset that is safe in every surface: ASCII alphanumerics
	// plus spaces, underscores, dots, and hyphens. Leading character must be
	// alphanumeric so the email local-part sanitizer has something to keep.
	// Prevents CRLF injection in email headers and HTML injection in the body.
	name: z
		.string()
		.min(1)
		.max(64)
		.regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/, {
			message:
				"name must start with a letter or digit and contain only letters, digits, spaces, underscores, dots, and hyphens",
		}),
	domain: z.string().optional(),
	public_url: z.string().url().optional(),
	port: z.number().int().min(1).max(65535).default(3100),
	role: z.string().min(1).default("swe"),
	model: z.string().min(1).default("claude-opus-4-7"),
	// Deprecated. Superseded by `roles.judge.model`. Still parsed for
	// backward compatibility: when roles.judge.model is unset, judge_model
	// serves as the judge role model and the boot log says so. Remove it
	// from phantom.yaml once roles.judge.model is set.
	judge_model: z.string().min(1).optional(),
	// Per-role model, effort and timeout overrides for the helper
	// subprocesses (gate, reflector, judge, utility). Omitted keys inherit
	// from the top-level model and effort. Unknown keys fail config load.
	roles: ModelRolesSchema.optional(),
	// Provider selection. Defaults to { type: "anthropic" }, which is identical in behavior to
	// omitting the block entirely and matches every deployment that existed before Phase 2.
	// The effective env vars are computed by buildProviderEnv() in config/providers.ts and
	// merged into the Agent SDK subprocess environment at query() time.
	provider: ProviderSchema,
	effort: EffortSchema.default("max"),
	max_budget_usd: z.number().min(0).default(0),
	timeout_minutes: z.number().min(1).default(240),
	peers: z.record(z.string(), PeerConfigSchema).optional(),
	// Added in v0.20 PR 6. Both are optional on disk so existing phantom.yaml
	// files without these blocks keep loading; defaults fill in at parse time.
	permissions: PermissionsConfigSchema,
	evolution: EvolutionUiConfigSchema,
});

export const SlackChannelConfigSchema = z.object({
	enabled: z.boolean().default(false),
	bot_token: z.string().min(1),
	app_token: z.string().min(1),
	default_channel_id: z.string().optional(),
	default_user_id: z.string().optional(),
	owner_user_id: z.string().optional(),
});

export const TelegramChannelConfigSchema = z.object({
	enabled: z.boolean().default(false),
	bot_token: z.string().min(1),
	// P2.4: opt-in for reaction-as-feedback in groups. The bot must be a
	// chat administrator for Telegram to deliver message_reaction updates.
	// Has no effect in 1:1 DMs (no admin role exists). Defaults to false
	// since Phantom Telegram's primary use case is 1:1.
	enable_message_reactions: z.boolean().default(false),
	// P3: Telegram numeric user IDs authorized to interact with the bot.
	// Empty array (default) means no access control — backwards compatible.
	// Find your ID by sending any message to @userinfobot on Telegram.
	// Use the numeric ID, not your @username.
	// P5.5: Validate format to prevent obviously-invalid values (negative, empty, non-numeric).
	owner_user_ids: z
		.array(z.string().regex(/^\d+$/, "Telegram user IDs must be numeric strings (e.g., '123456789')"))
		.default([]),
	// P5.5: Optional custom rejection message for non-owners in DMs.
	// Defaults to Phantom's standard message. Useful for forks and private deployments.
	rejection_reply: z.string().optional(),
	// P6: Enable proactive first-run intro message. When true, sends a welcome
	// message to the first owner in owner_user_ids on first startup.
	// Intro tracked in channel_intros table to prevent re-sending.
	send_intro: z.boolean().default(false),
	// P8: Webhook mode configuration. When webhook_url is set, uses webhook transport
	// instead of long-polling. Webhook mode is more efficient for production deployments.
	// webhook_url: Public HTTPS URL where Telegram sends updates (e.g., https://example.com/telegram/webhook)
	// webhook_secret: Optional token to verify webhook requests are from Telegram
	// verify_webhook_source_ip: Optional defense-in-depth check that verifies requests come from Telegram's IP ranges
	webhook_url: z.string().url().optional(),
	webhook_secret: z.string().optional(),
	verify_webhook_source_ip: z.boolean().default(false),
	// Reaction that cancels the running turn when applied to the in-flight
	// message (agent interrupt). Must be in Telegram's reaction-emoji
	// allowlist (so not 🛑 like Talk). Defaults to 😡 when omitted.
	interrupt_reaction: z.string().optional(),
});

export const EmailChannelConfigSchema = z.object({
	enabled: z.boolean().default(false),
	imap: z.object({
		host: z.string().min(1),
		port: z.number().int().min(1).default(993),
		user: z.string().min(1),
		pass: z.string().min(1),
		tls: z.boolean().default(true),
	}),
	smtp: z.object({
		host: z.string().min(1),
		port: z.number().int().min(1).default(587),
		user: z.string().min(1),
		pass: z.string().min(1),
		tls: z.boolean().default(false),
	}),
	from_address: z.string().email(),
	from_name: z.string().min(1).default("Phantom"),
	// Inbound sender allowlist (case-insensitive). Empty/undefined allows all.
	allowed_senders: z.array(z.string().min(3)).optional(),
});

export const WebhookChannelConfigSchema = z.object({
	enabled: z.boolean().default(false),
	secret: z.string().min(16),
	sync_timeout_ms: z.number().int().min(1000).default(25000),
});

export const NextcloudChannelConfigSchema = z
	.object({
		enabled: z.boolean().default(false),
		shared_secret: z.string().min(16),
		talk_server: z.string().min(1),
		room_token: z.string().min(1),
		webhook_path: z.string().default("/nextcloud/webhook"),
		port: z.number().int().min(1).max(65535).default(3200),
		bot_id: z.string().optional(),
		session_window_minutes: z.number().int().min(1).default(30),
		// Phase 3: Owner access control - only this user can trigger the bot
		// Matches Nextcloud user ID (from webhook payload actor.id field)
		// When omitted, bot responds to everyone (backward compatible)
		owner_user_id: z.string().optional(),
		// Working text (progressive updates): a transient placeholder is
		// posted via the service-account USER chat API, edited with tool
		// activity while the turn runs, and deleted once the response is
		// delivered. The Bot API still cannot edit messages; this requires
		// phantom_id/phantom_app_pass and the edit-messages capability
		// (Talk 20+). While active the emoji reaction ladder is suppressed.
		enable_progressive_updates: z.boolean().optional(),
		// Minimum interval between placeholder edits (default 1000ms)
		progressive_update_throttle_ms: z.number().int().min(500).max(10000).optional(),
		// Enable feedback collection via reaction prompts (👍/👎)
		enable_feedback: z.boolean().default(true),
		// Talk 24+: scope sessions to the thread a message belongs to and
		// post responses back into that thread (default: true)
		enable_threads: z.boolean().default(true),
		// Phase 6: Proactive intro message
		// Send welcome message on first startup
		send_intro: z.boolean().default(false),
		// Reaction that cancels the running turn when applied to the
		// in-flight message (agent interrupt). Defaults to 🛑 when omitted.
		interrupt_reaction: z.string().optional(),
		// Talk 24 file shares: service-account credentials used to download
		// files shared into the conversation over WebDAV. The account must be
		// a room participant to see the conversation folder share mount.
		// Both keys required for fetching; with either missing, file shares
		// are announced to the room but not downloaded.
		phantom_id: z.string().optional(),
		phantom_app_pass: z.string().optional(),
	})
	.strict();

export const ChannelsConfigSchema = z.object({
	slack: SlackChannelConfigSchema.optional(),
	telegram: TelegramChannelConfigSchema.optional(),
	email: EmailChannelConfigSchema.optional(),
	webhook: WebhookChannelConfigSchema.optional(),
	nextcloud: NextcloudChannelConfigSchema.optional(),
});

export type ChannelsConfig = z.infer<typeof ChannelsConfigSchema>;

export const MemoryConfigSchema = z.object({
	qdrant: z
		.object({
			url: z.string().url().default("http://localhost:6333"),
		})
		.default({}),
	ollama: z
		.object({
			url: z.string().url().default("http://localhost:11434"),
			model: z.string().min(1).default("nomic-embed-text"),
		})
		.default({}),
	collections: z
		.object({
			episodes: z.string().min(1).default("episodes"),
			semantic_facts: z.string().min(1).default("semantic_facts"),
			procedures: z.string().min(1).default("procedures"),
		})
		.default({}),
	embedding: z
		.object({
			dimensions: z.number().int().positive().default(768),
			batch_size: z.number().int().positive().default(32),
		})
		.default({}),
	context: z
		.object({
			max_tokens: z.number().int().positive().default(50000),
			episode_limit: z.number().int().positive().default(10),
			fact_limit: z.number().int().positive().default(20),
			procedure_limit: z.number().int().positive().default(5),
		})
		.default({}),
});
