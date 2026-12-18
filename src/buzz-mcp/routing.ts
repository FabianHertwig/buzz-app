// The routing tools: an agent manages its own routing (NIP-AP "Routing"): what
// each wake does once it wakes the agent, and the functions that can handle a
// wake without a turn. Routes, functions and the settings
// are records in the agent's attention channel on its community, signed as the
// agent; a controller, such as a plugin's, runs them. Only the in-app server
// offers the tools, and only for an agent whose Attention is kept on its
// community.
import {
  DEFAULT_MIN_CONFIDENCE,
  DEFAULT_TIMEOUT_SECS,
  functionSlug,
  routeSlug,
  SETTINGS_SLUG,
  type FunctionValue,
  type RouteValue,
  type RoutingValue,
} from "../features/agents/routing-records";
import type { RoutingStore } from "../features/agents/routing-store";
import { type BuzzToolName, TOOL_TITLES } from "./tool-titles";
import type { Tool } from "./tools";

const str = { type: "string" } as const;
const key = {
  ...str,
  description:
    'What the route is for: "mention" (every message that mentions you, your owner\'s too), or a watch or timer\'s slug, "watch/<id>".',
};
const fnId = {
  ...str,
  description: "Function id: 1-64 letters, digits, '.', '_' or '-'.",
};
const GUIDE =
  "Routing is stored in your attention channel on your community, as your Attention is, and a controller your owner chose runs it. Report conflicts or failures. A wake with no route is handled without routing: a mention starts a turn, and a watch with a classifier lets the classifier decide whether to start one. A write changes only the record you read: if someone else changed it first, it fails with the record as it is now, and you decide whether to write again.";
const tool = (
  name: BuzzToolName,
  description: string,
  properties: Readonly<Record<string, object>>,
  required: readonly string[] = [],
  readOnly = false,
): Tool => ({
  name,
  title: TOOL_TITLES[name],
  description,
  inputSchema: {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  },
  ...(readOnly ? { annotations: { readOnlyHint: true } } : {}),
});

const routeSchema = {
  type: "object",
  description:
    'Exactly one of to and choice. to: "turn", "drop" or "fn:<id>". choice: {instructions, options: {<target>: when to pick it}} with 2 to 8 options, each target as in to; a model picks one for the wake. A timer\'s route is turn or fn:<id>.',
  properties: {
    to: str,
    choice: {
      type: "object",
      properties: {
        instructions: { ...str, description: "At most 8,192 bytes." },
        options: {
          type: "object",
          additionalProperties: { ...str, description: "At most 2,048 bytes." },
        },
      },
      required: ["instructions", "options"],
      additionalProperties: false,
    },
    min_confidence: {
      type: "number",
      description: `With choice: a choice under this confidence goes to turn; above 0, at most 1, default ${DEFAULT_MIN_CONFIDENCE}.`,
    },
  },
  additionalProperties: false,
} as const;
const functionSchema = {
  type: "object",
  description: `The function. source defines run, which receives the wake and the tools, and returns drop, done or escalate. It can call only the agent's tools listed in tools, with your own permissions.`,
  properties: {
    name: str,
    language: {
      ...str,
      description: 'Lowercase letters, such as "js"; default "js".',
    },
    tools: {
      type: "array",
      items: str,
      description: "The tools it may call: at most 64, unique.",
    },
    source: { ...str, description: "At most 49,152 bytes." },
    timeout_secs: {
      type: "integer",
      description: `1-20, default ${DEFAULT_TIMEOUT_SECS}.`,
    },
  },
  required: ["tools", "source"],
  additionalProperties: false,
} as const;

export const ROUTING_TOOLS: readonly Tool[] = [
  tool(
    "attn_route_list",
    `Lists your routes, the ids of your functions, your routing settings, and any records a reader skips and why. ${GUIDE}`,
    {},
    [],
    true,
  ),
  tool(
    "attn_route_set",
    `Sets the route for "mention" or a watch or timer's slug. A route says what a wake does: start a turn, drop it, run a function, or let a model choose among them. ${GUIDE}`,
    { key, route: routeSchema },
    ["key", "route"],
  ),
  tool(
    "attn_route_remove",
    'Removes the route for "mention" or a watch or timer\'s slug; that wake is then handled without routing (a mention starts a turn; a watch\'s classifier, if it has one, decides). A route stored in a form this app can\'t read isn\'t yours to remove: your owner removes it on their Attention tab. Returns result: "removed", or "absent" when there was none.',
    { key },
    ["key"],
  ),
  tool(
    "attn_fn_list",
    "Lists your functions: id, name, language and tools.",
    {},
    [],
    true,
  ),
  tool(
    "attn_fn_show",
    "Shows one of your functions, source included.",
    { id: fnId },
    ["id"],
    true,
  ),
  tool(
    "attn_fn_set",
    `Saves a function, replacing its earlier version. ${GUIDE}`,
    { id: fnId, function: functionSchema },
    ["id", "function"],
  ),
  tool(
    "attn_fn_remove",
    'Removes a function. A route that points to it sends its wakes to a turn that says it cannot run, until you change it. A function stored in a form this app can\'t read isn\'t yours to remove: your owner removes it on their Attention tab. Returns result: "removed", or "absent".',
    { id: fnId },
    ["id"],
  ),
  tool(
    "attn_telemetry",
    "Turns routing telemetry on or off; it is off by default. While on, each wake your routes drop and each wake a function handles is posted to your diagnostics channel: the route, the option taken and a reason, with the message's link and no text of it. Turn it on to diagnose routing, and off when you're done.",
    { on: { type: "boolean" } },
    ["on"],
  ),
];

type Args = Readonly<Record<string, unknown>>;
const NAMES = new Set(ROUTING_TOOLS.map((item) => item.name));
export const isRoutingTool = (name: string) => NAMES.has(name);

const fail = (message: string): never => {
  throw new Error(`invalid: ${message}`);
};
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** A stored value as the tools show it: without its record `type`. */
const shown = ({ type: _, ...rest }: RoutingValue) => rest;

function routeKey(args: Args) {
  const value = args.key;
  if (
    typeof value !== "string" ||
    !(value === "mention" || /^watch\/[!-~]{1,64}$/.test(value))
  )
    return fail('key is "mention", or a watch or timer\'s slug, "watch/<id>"');
  return value;
}
function functionId(args: Args) {
  const value = args.id;
  if (typeof value !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(value))
    return fail("id is 1-64 letters, digits, '.', '_' or '-'");
  return value;
}

/** Runs routing tool `name`. A throw is a tool error for the agent to read. */
export async function callRoutingTool(
  routing: RoutingStore,
  name: string,
  args: Args,
) {
  return JSON.stringify(await run(routing, name, args), null, 1);
}

async function run(
  routing: RoutingStore,
  name: string,
  args: Args,
): Promise<object> {
  /** Removes `slug`; "absent" says nothing was there to remove. */
  const remove = async (slug: string) => ({
    result: (await routing.update(slug, () => null)).changed
      ? "removed"
      : "absent",
  });
  switch (name) {
    case "attn_route_list": {
      const set = await routing.read();
      return {
        routes: Object.fromEntries(
          Object.entries(set.routes).map(([route, { value }]) => [
            route,
            shown(value),
          ]),
        ),
        functions: Object.keys(set.functions),
        telemetry: set.settings?.value.telemetry === true,
        skipped: Object.values(set.skipped).map(({ slug, problem }) => ({
          slug,
          problem,
        })),
      };
    }
    case "attn_route_set": {
      const route = routeKey(args);
      const given = args.route;
      if (!isObject(given)) return fail("route is an object");
      // A route the agent writes is its own: a runtime that migrates
      // classifiers never rewrites it.
      const { migrated: _m, classifier_hash: _h, ...own } = given;
      const value = { ...own, type: "route" } as RouteValue;
      const targets = value.choice?.options
        ? Object.keys(value.choice.options)
        : value.to
          ? [value.to]
          : [];
      // A timer brings no event to choose on or to drop: the store checks the
      // route against the Attention it syncs with.
      await routing.update(routeSlug(route), () => value);
      // Only a route to a function has anything more to look up.
      let note: string | undefined;
      if (targets.some((target) => target.startsWith("fn:"))) {
        try {
          const { functions } = await routing.read();
          const missing = targets
            .filter((target) => target.startsWith("fn:"))
            .filter((target) => !functions[target.slice(3)]);
          if (missing.length)
            note = `No function ${missing.map((target) => target.slice(3)).join(", ")} yet: a wake routed to it starts a turn that says it cannot run.`;
        } catch {
          note =
            "Saved. The functions it routes to could not be looked up; list them to check each exists.";
        }
      }
      return { result: "saved", ...(note && { note }) };
    }
    case "attn_route_remove":
      return remove(routeSlug(routeKey(args)));
    case "attn_fn_list": {
      const { functions } = await routing.read();
      return {
        functions: Object.entries(functions).map(([id, { value }]) => ({
          id,
          ...(value.name !== undefined && { name: value.name }),
          language: value.language,
          tools: value.tools,
        })),
      };
    }
    case "attn_fn_show": {
      const id = functionId(args);
      const found = (await routing.read()).functions[id];
      if (!found) throw new Error(`not-found: no function ${id}`);
      return {
        id,
        ...shown(found.value),
        timeout_secs: found.value.timeout_secs ?? DEFAULT_TIMEOUT_SECS,
      };
    }
    case "attn_fn_set": {
      const id = functionId(args);
      const given = args.function;
      if (!isObject(given)) return fail("function is an object");
      await routing.update(
        functionSlug(id),
        () => ({ language: "js", ...given, type: "function" }) as FunctionValue,
      );
      return { result: "saved" };
    }
    case "attn_fn_remove":
      return remove(functionSlug(functionId(args)));
    case "attn_telemetry": {
      if (typeof args.on !== "boolean") return fail("on is true or false");
      const on = args.on;
      await routing.update(SETTINGS_SLUG, (current) =>
        (current?.value as { telemetry?: boolean } | undefined)?.telemetry ===
        on
          ? undefined
          : { type: "routing-settings", telemetry: on },
      );
      return { telemetry: on };
    }
    default:
      throw new Error(`No tool ${name}`);
  }
}
