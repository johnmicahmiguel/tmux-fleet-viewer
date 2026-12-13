// Estimated API list prices, to turn local token counts into a dollar figure.
// A Max subscription does not bill per token, so this is an "API equivalent"
// estimate only. Prices are US dollars per million tokens, first-party API
// rates as of 2026-12 (Claude API skill, cached 2026-11-03). Cache writes cost
// 1.25x input (5 minute TTL) or 2x input (1 hour TTL). Cache reads differ by
// model, so each row names its own. Fast mode bills 2x on the models that offer it.

export interface Price {
  input: number;
  output: number;
  cacheRead: number;
}

const P = (input: number, output: number, cacheRead: number): Price => ({ input, output, cacheRead });

/** Exact model ids (date suffix removed). */
export const PRICES: Record<string, Price> = {
  "claude-fable-5-2": P(8, 40, 0.2),
  "claude-mythos-5-2": P(8, 40, 0.2),
  "claude-fable-5-1": P(10, 50, 0.25),
  "claude-mythos-5-1": P(10, 50, 0.25),
  "claude-fable-5": P(10, 50, 1),
  "claude-mythos-5": P(10, 50, 1),
  "claude-opus-5-5": P(4, 20, 0.2),
  "claude-opus-5": P(5, 25, 0.5),
  "claude-opus-4-8": P(5, 25, 0.5),
  "claude-opus-4-7": P(5, 25, 0.5),
  "claude-opus-4-6": P(5, 25, 0.5),
  "claude-opus-4-5": P(5, 25, 0.5),
  "claude-opus-4-1": P(15, 75, 1.5),
  "claude-opus-4": P(15, 75, 1.5),
  "claude-sonnet-5-5": P(2, 10, 0.1),
  "claude-sonnet-5": P(2, 10, 0.2),
  "claude-sonnet-4-6": P(3, 15, 0.3),
  "claude-sonnet-4-5": P(3, 15, 0.3),
  "claude-sonnet-4": P(3, 15, 0.3),
  "claude-haiku-5-5": P(0.1, 0.5, 0.01),
  "claude-haiku-4-5": P(1, 5, 0.1),
};

// A model id that is not in the table falls back to the newest price of its
// family, and the answer says it is a guess.
const FAMILY: [RegExp, string][] = [
  [/fable|mythos/, "claude-fable-5-2"],
  [/opus/, "claude-opus-5-5"],
  [/sonnet/, "claude-sonnet-5-5"],
  [/haiku/, "claude-haiku-5-5"],
];

export function normalizeModel(model: string): string {
  return model
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, "") // "[1m]" context tags
    .replace(/-\d{8}$/, "") // date snapshots
    .replace(/@.*$/, "") // vertex style "@date"
    .replace(/^(?:[a-z]+\.)?anthropic\./, ""); // bedrock style prefixes
}

export function priceFor(model: string): { price: Price; exact: boolean } | null {
  const id = normalizeModel(model);
  const exact = PRICES[id];
  if (exact) return { price: exact, exact: true };
  for (const [re, key] of FAMILY) if (re.test(id)) return { price: PRICES[key], exact: false };
  return null;
}

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

/** Estimated cost in dollars, or null when the model is unknown. */
export function costOf(model: string, t: TokenCounts, fast = false): number | null {
  const p = priceFor(model);
  if (!p) return null;
  const { input, output, cacheRead } = p.price;
  const dollars =
    (t.input * input + t.output * output + t.cacheRead * cacheRead + t.cacheWrite5m * input * 1.25 + t.cacheWrite1h * input * 2) / 1e6;
  return fast ? dollars * 2 : dollars;
}
