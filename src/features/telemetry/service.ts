import { Service, type Context } from "@deepseek-ai/cordis";
import type { TelemetrySubscriptionOptions, TelemetryTopics } from "./events";
import { telemetryEmitter, type TelemetryEmitter } from "./emitter";

export type { TelemetrySubscriptionOptions } from "./events";

export type Telemetry<Topics extends object = TelemetryTopics> = Readonly<{
  /** Older hosts without this flag do not enforce community filters. */
  communityScopes: true;
  subscribe<K extends Extract<keyof Topics, string>>(
    topic: K,
    listener: (event: Topics[K]) => void,
    options?: TelemetrySubscriptionOptions,
  ): () => void;
}>;

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Optional on older hosts. All registrations belong to the calling scope. */
    telemetry?: Telemetry;
  }
}

export class TelemetryService<Topics extends object = TelemetryTopics>
  extends Service
  implements Telemetry<Topics>
{
  readonly communityScopes = true;
  constructor(
    ctx: Context,
    private readonly emitter: TelemetryEmitter<Topics> = telemetryEmitter as unknown as TelemetryEmitter<Topics>,
  ) {
    super(ctx, "telemetry");
  }
  subscribe<K extends Extract<keyof Topics, string>>(
    topic: K,
    listener: (event: Topics[K]) => void,
    options?: TelemetrySubscriptionOptions,
  ) {
    return this.ctx.effect(() =>
      this.emitter.subscribe(topic, listener, options),
    );
  }
}
