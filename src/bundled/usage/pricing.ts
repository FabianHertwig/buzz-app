// Estimated cost of token counts at providers' published list prices, from
// the price data `@pydantic/genai-prices` bundles. Harnesses that record their
// own cost are not estimated.
//
// Keep no price data or per-model corrections here: we rely on genai-prices
// alone so that nobody has to keep prices current. When a price is wrong or a
// model is missing, fix it upstream in genai-prices and bump the package.
import type { calcPrice } from "@pydantic/genai-prices";
import type { TokenCounts } from "../../features/agents/service";

let calc: typeof calcPrice | undefined;

/** Loads the price data, about 1 MB, when Usage first needs it rather than
 * with the app. `estimateCost` knows no rates before it resolves. */
export async function loadPrices() {
  calc ??= (await import("@pydantic/genai-prices")).calcPrice;
}

/** The Claude model a provider names, without its prefix or a dated
 * snapshot's date: `databricks-claude-sonnet-5-5`, `claude-haiku-4-5-20251001`. */
export const claudeModel = (model: string) =>
  model.slice(Math.max(0, model.indexOf("claude-"))).replace(/-\d{8}$/, "");

/** Name prefixes that gateways add to the model an endpoint serves:
 * `databricks-glm-5-3-flash`, `gateway-gpt-6-luna`. Only these are
 * removed; any other leading segment could be part of a different model's
 * name (`azure-openai-gpt-6-luna` is not known to be OpenAI's `gpt-6-luna`). */
const GATEWAY_PREFIX = /^(?:databricks|gateway)-/;

/** The names a model ID may be listed under, most literal first: the ID as
 * `claudeModel` leaves it, then without a gateway's dotted namespaces
 * (`catalog.schema.`), then also without a known gateway prefix
 * (`GATEWAY_PREFIX`), each also with dash-separated version numbers as dots
 * (`5-3` as `5.3`). No other segment is stripped, so an unknown alias stays
 * unpriced rather than taking the price of a model its name ends with. */
export function modelNames(model: string): string[] {
  const names = new Set([claudeModel(model)]);
  const bare = model.replace(/^(?:[A-Za-z_]\w*\.)+(?=[A-Za-z])/, "");
  for (const name of [model, bare, bare.replace(GATEWAY_PREFIX, "")]) {
    names.add(name);
    names.add(name.replace(/(\d)-(?=\d)/g, "$1."));
  }
  return [...names];
}
/** The name the price data lists each model ID under, or null when none. */
const listed = new Map<string, string | null>();
function listedName(model: string, price: typeof calcPrice) {
  let name = listed.get(model);
  if (name === undefined) {
    const probe = { input_tokens: 1, output_tokens: 1 };
    name =
      modelNames(model).find((candidate) => price(probe, candidate)) ?? null;
    listed.set(model, name);
  }
  return name;
}

/** The estimated USD of the known counts, `partial` when one it prices is
 * unknown, and without `usd` when none is known; undefined when the model has
 * no known rates. */
export function estimateCost(
  model: string,
  tokens: TokenCounts,
): { usd?: number; partial: boolean } | undefined {
  const { input, output, cacheRead, cacheWrite, cacheWrite1h } = tokens;
  const priced = [input, output, cacheRead, cacheWrite];
  const name = calc && listedName(model, calc);
  if (!calc || !name) return undefined;
  const price = calc(
    {
      // The price data counts cached prompt tokens in the input.
      input_tokens: (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0),
      output_tokens: output ?? 0,
      cache_read_tokens: cacheRead ?? 0,
      cache_write_tokens: cacheWrite ?? 0,
      cache_write_1h_tokens: Math.min(cacheWrite1h ?? 0, cacheWrite ?? 0),
    },
    name,
  );
  if (!price) return undefined;
  if (priced.every((count) => count === undefined)) return { partial: true };
  return {
    usd: price.total_price,
    partial: priced.some((count) => count === undefined),
  };
}
