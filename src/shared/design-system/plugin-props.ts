// What plugins may pass to a shared component. Each file in `ui/` that
// plugins get exports `plugin`, a prop list made with `pluginProps`. The
// plugin `ui` service builds its controls from those lists, so a component
// offers plugins only the props its own file names.
//
// Plugins are usually plain JS and can pass anything. Every validator treats a
// value of the wrong type as absent, so the prop falls back to its `or` value,
// or stays unset.
import {
  type AriaAttributes,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";

/** A plugin's props as they arrive: anything at all. */
export type RawProps = Readonly<Record<string, unknown>>;

declare const types: unique symbol;

/**
 * One host prop a plugin may set. `In` is what a plugin passes, `Out` what the
 * host component gets, `Names` the plugin props it reads when they are not its
 * own key, and `Fills` whether it always has a value.
 */
export type PluginProp<
  In,
  Out,
  Names extends string = never,
  Fills extends boolean = false,
> = {
  /** Types only; there is no such value. */
  readonly [types]: { in: In; out: Out; names: Names; fills: Fills };
  /** The host prop's value, or `undefined` to leave it unset. */
  readonly read: (props: RawProps, key: string) => Out | undefined;
  /** Used when the plugin leaves the prop out or passes the wrong type. */
  or<const D>(fallback: D): PluginProp<In | D, Out | D, Names, true>;
  /** Reads these plugin props instead of the key, the first one that is valid. */
  from<const N extends string>(
    ...names: [N, ...N[]]
  ): PluginProp<In, Out, N, Fills>;
  /** Leaves the prop unset unless `applies` holds for the plugin's props. */
  when(applies: (props: RawProps) => boolean): PluginProp<In, Out, Names>;
};

/**
 * Callable on one value, like a plain check, and usable in a prop list. `R` is
 * what the check returns; without `undefined` in it, the prop always has a value.
 */
export type Validator<In, R = In | undefined> = ((value: unknown) => R) &
  PluginProp<
    In,
    Exclude<R, undefined>,
    never,
    undefined extends R ? false : true
  >;

type Spec = {
  check: (value: unknown) => unknown;
  derive?: ((props: RawProps) => unknown) | undefined;
  names?: readonly string[] | undefined;
  fallback?: { value: unknown } | undefined;
  applies?: ((props: RawProps) => boolean) | undefined;
};

function entry<In, Out>(spec: Spec): PluginProp<In, Out> {
  const read = (props: RawProps, key: string) => {
    if (spec.applies && !spec.applies(props)) return undefined;
    let value: unknown;
    if (spec.derive) value = spec.derive(props);
    else
      for (const name of spec.names ?? [key]) {
        value = spec.check(props[name]);
        if (value !== undefined) break;
      }
    return value === undefined ? spec.fallback?.value : value;
  };
  return {
    read,
    or: (value: unknown) => entry({ ...spec, fallback: { value } }),
    from: (...names: string[]) => entry({ ...spec, names }),
    when: (applies: (props: RawProps) => boolean) =>
      entry({ ...spec, applies }),
  } as unknown as PluginProp<In, Out>;
}

/**
 * A validator from a check that returns the host's value, or `undefined` for a
 * value of the wrong type. `In` is what plugins are told to pass.
 */
export function validator<In, R = In | undefined>(
  check: (value: unknown) => R,
): Validator<In, R> {
  return Object.assign(check, entry({ check })) as never;
}

/**
 * A prop computed from several plugin props, such as a list that comes either
 * grouped or flat. `names` are the plugin props it reads.
 */
export function derive<const N extends string, R>(
  names: readonly [N, ...N[]],
  read: (props: RawProps) => R,
): PluginProp<
  unknown,
  Exclude<R, undefined>,
  N,
  undefined extends R ? false : true
> {
  return entry({ check: () => undefined, derive: read, names }) as never;
}

export const bool = validator<boolean>((value) =>
  typeof value === "boolean" ? value : undefined,
);
export const str = validator<string>((value) =>
  typeof value === "string" ? value : undefined,
);
/** A finite number. */
export const num = validator<number>((value) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined,
);
export const int = validator<number>((value) =>
  typeof value === "number" && Number.isInteger(value) ? value : undefined,
);
/**
 * Anything React can render. A function is not one, so it is dropped: some
 * host components take a render function where plugins get a plain node.
 */
export const node = validator<ReactNode>((value) =>
  typeof value === "function" ? undefined : (value as ReactNode),
);
export const element = validator<ReactElement>((value) =>
  isValidElement(value) ? value : undefined,
);
/** A person's or agent's public key, as 64 lowercase hex digits. */
export const pubkey = validator<string>((value) =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : undefined,
);
/** A list of strings, or nothing when it is not one. */
export const strings = validator<readonly string[], string[] | undefined>(
  (value) =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : undefined,
);

type AnyFunction = (...args: never[]) => unknown;
type Callable = (...args: unknown[]) => unknown;
/** The plain check: the function itself, or `undefined`. */
type FunctionCheck = <T>(value: T) => (T & Callable) | undefined;
const isFunction: FunctionCheck = (value) =>
  typeof value === "function" ? (value as typeof value & Callable) : undefined;

/**
 * A callback the host calls with no arguments, so plugins never see its event.
 * Called on one value, it returns the function itself.
 */
export const fn: FunctionCheck & PluginProp<AnyFunction, () => void> =
  Object.assign(
    (value: unknown) => isFunction(value),
    entry<AnyFunction, () => void>({
      check: (value) => {
        const callback = isFunction(value);
        return callback && (() => void callback());
      },
    }),
  ) as never;

/**
 * A callback the host calls with only its first argument, the new value, so
 * plugins never see Base UI's event details.
 */
export const valueFn: FunctionCheck &
  PluginProp<AnyFunction, (value: unknown) => void> = Object.assign(
  (value: unknown) => isFunction(value),
  entry<AnyFunction, (value: unknown) => void>({
    check: (value) => {
      const callback = isFunction(value);
      return callback && ((next: unknown) => void callback(next));
    },
  }),
) as never;

/** One of `allowed`; anything else falls back instead of reaching an internal style. */
export function oneOf<const T extends readonly (string | number)[]>(
  ...allowed: T
): Validator<T[number]> {
  return validator<T[number]>((value) =>
    allowed.find((option) => option === value),
  );
}

/** Plain-JS lists may hold anything; keep only the objects. */
export function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is Record<string, unknown> =>
          typeof item === "object" && item !== null,
      )
    : [];
}

/**
 * A trigger for an anchored hint, which attaches handlers and a ref to it. A
 * plugin's own component may drop both, so anything but a native element gets
 * a span.
 */
export const anchor = validator<
  ReactNode,
  ReactElement<Pick<AriaAttributes, "aria-describedby">>
>((value) =>
  isValidElement<Pick<AriaAttributes, "aria-describedby">>(value) &&
  typeof value.type === "string"
    ? value
    : createElement("span", null, value as ReactNode),
);

// Union props, such as a `label` or an `aria-label`, offer every member's keys.
type AllKeys<T> = T extends unknown ? keyof T : never;
type ValueAt<T, K extends PropertyKey> = T extends unknown
  ? K extends keyof T
    ? T[K]
    : never
  : never;
/** The host needs a value: some member has the key, and none can leave it out. */
type Needs<T, K extends PropertyKey> = T extends unknown
  ? K extends keyof T
    ? Partial<Pick<T, K>> extends Pick<T, K>
      ? false
      : undefined extends T[K]
        ? false
        : true
    : false
  : never;

type AnyProp = PluginProp<unknown, unknown, string, boolean>;
/** Any prop list. */
export type PluginPropRecord = Readonly<Record<string, AnyProp>>;
type Types<P> = P extends {
  readonly [types]: infer T extends {
    in: unknown;
    out: unknown;
    names: string;
    fills: boolean;
  };
}
  ? T
  : { in: never; out: never; names: never; fills: false };

/** A component's prop list, keyed by its own prop names. */
export type PluginPropList<Props> = {
  readonly [K in AllKeys<Props>]?: PluginProp<
    unknown,
    // `undefined` leaves the prop unset.
    ValueAt<Props, K> | undefined,
    string,
    boolean
  >;
};

type ListCheck<Props, List> = {
  [K in keyof List]: K extends AllKeys<Props>
    ? [Needs<Props, K>] extends [true]
      ? PluginProp<unknown, unknown, string, true>
      : unknown
    : ["not a prop of this component"];
};

/**
 * Declares which of a component's props plugins may use and how each one is
 * read. Keys must be the component's own props, each value must fit its prop,
 * and a prop the component requires needs an `or` value.
 *
 *     export const plugin = pluginProps<ComponentProps<typeof Badge>>()({
 *       children: node,
 *       tone: oneOf("neutral", "success").or("neutral"),
 *     });
 */
export function pluginProps<Props>() {
  return <const List extends PluginPropList<Props>>(
    list: List & ListCheck<Props, List>,
  ): List => list;
}

/** What a list hands its component. */
export type PluginHostProps<List> = {
  -readonly [K in keyof List as Types<List[K]>["fills"] extends true
    ? K
    : never]: Types<List[K]>["out"];
} & {
  -readonly [K in keyof List as Types<List[K]>["fills"] extends true
    ? never
    : K]?: Types<List[K]>["out"];
};

/** The host props a list reads from a plugin's props; unset props are left out. */
export function readPluginProps<List extends PluginPropRecord>(
  list: List,
  props: RawProps,
): PluginHostProps<List> {
  const host: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(list)) {
    const value = prop.read(props, key);
    if (value !== undefined) host[key] = value;
  }
  return host as PluginHostProps<List>;
}

type NameAt<List, K extends keyof List> = [Types<List[K]>["names"]] extends [
  never,
]
  ? K
  : Types<List[K]>["names"];
type ListNames<List> = { [K in keyof List]-?: NameAt<List, K> }[keyof List];
type Accepted<List, Name> = {
  [K in keyof List]-?: Name extends NameAt<List, K>
    ? Types<List[K]>["in"]
    : never;
}[keyof List];
type Rejected<Contract, List, Extra extends PropertyKey> = {
  [Name in Exclude<AllKeys<Contract>, Extra>]: [
    Exclude<ValueAt<Contract, Name>, undefined>,
  ] extends [Accepted<List, Name>]
    ? never
    : Name;
}[Exclude<AllKeys<Contract>, Extra>];

/**
 * `unknown` when a list reads exactly the props of a plugin-facing contract,
 * and accepts each one's type; otherwise an object naming what is off. `Extra`
 * are contract props a custom adapter reads itself.
 */
export type ContractCheck<Contract, List, Extra extends PropertyKey = never> = [
  Exclude<AllKeys<Contract>, ListNames<List> | Extra>,
  Exclude<ListNames<List>, AllKeys<Contract>>,
  Rejected<Contract, List, Extra>,
] extends [never, never, never]
  ? unknown
  : {
      "contract props the list does not read": Exclude<
        AllKeys<Contract>,
        ListNames<List> | Extra
      >;
      "list props missing from the contract": Exclude<
        ListNames<List>,
        AllKeys<Contract>
      >;
      "contract props the list rejects": Rejected<Contract, List, Extra>;
    };
