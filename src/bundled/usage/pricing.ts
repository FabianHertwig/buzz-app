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
type ListedModel = Readonly<{
  name: string;
  pricesOutput: boolean;
  pricesRead: boolean;
  pricesWrite: boolean;
}>;
/** The listed entry the price data holds for each model ID, or null when none. */
const listed = new Map<string, ListedModel | null>();
function listedModel(model: string, price: typeof calcPrice) {
  let entry = listed.get(model);
  if (entry === undefined) {
    const probe = { input_tokens: 1, output_tokens: 1 };
    entry = null;
    for (const candidate of modelNames(model)) {
      const hit = price(probe, candidate);
      if (hit) {
        entry = {
          name: candidate,
          pricesOutput: hit.model_price.output_mtok !== undefined,
          pricesRead: hit.model_price.cache_read_mtok !== undefined,
          pricesWrite:
            hit.model_price.cache_write_mtok !== undefined ||
            hit.model_price.cache_write_1h_mtok !== undefined,
        };
        break;
      }
    }
    listed.set(model, entry);
  }
  return entry;
}

/** The estimated USD of the known counts, `partial` when one it prices is
 * unknown, and without `usd` when none is known; undefined when the model has
 * no known rates. */
export function estimateCost(
  model: string,
  tokens: TokenCounts,
): { usd?: number; partial: boolean } | undefined {
  const { input, prompt, output, cacheRead, cacheWrite, cacheWrite1h } = tokens;
  const hit = calc && listedModel(model, calc);
  if (!calc || !hit) return undefined;
  const { name, pricesOutput, pricesRead, pricesWrite } = hit;
  // A prompt total prices every prompt token only when every cached bucket
  // this model prices separately is known.
  const usePrompt =
    input === undefined &&
    prompt !== undefined &&
    (cacheRead !== undefined || !pricesRead) &&
    (cacheWrite !== undefined || !pricesWrite);
  const priced = usePrompt
    ? [prompt, ...(pricesOutput ? [output] : [])]
    : [input, output, cacheRead, cacheWrite];
  if (priced.every((count) => count === undefined)) return { partial: true };
  const cached = (cacheRead ?? 0) + (cacheWrite ?? 0);
  const price = calc(
    {
      // The price data counts cached prompt tokens in the input.
      input_tokens: usePrompt
        ? Math.max(prompt, cached)
        : (input ?? 0) + cached,
      output_tokens: output ?? 0,
      cache_read_tokens: cacheRead ?? 0,
      cache_write_tokens: cacheWrite ?? 0,
      cache_write_1h_tokens: Math.min(cacheWrite1h ?? 0, cacheWrite ?? 0),
    },
    name,
  );
  if (!price) return undefined;
  return {
    usd: price.total_price,
    partial: priced.some((count) => count === undefined),
  };
}
