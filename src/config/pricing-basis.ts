import type { PhantomConfig } from "./types.ts";

// Cost figures the SDK reports are priced against Anthropic's published list
// prices. When the deployment runs on a different provider, those dollar
// figures are directionally useful but not literal, and every surface that
// shows money must say so. This derives the label once so the cost API and
// the evolution API cannot drift apart.

export type PricingBasis = {
	pricing: "list" | "unknown";
	provider: string;
	note: string;
};

export function pricingBasisFor(config: PhantomConfig | null | undefined): PricingBasis {
	const provider = config?.provider?.type ?? "unknown";
	if (provider === "anthropic") {
		return {
			pricing: "list",
			provider,
			note: "Dollar figures are priced at Anthropic list prices.",
		};
	}
	return {
		pricing: "unknown",
		provider,
		note: `Dollar figures are estimates at Anthropic list prices. This deployment runs on ${provider}.`,
	};
}
