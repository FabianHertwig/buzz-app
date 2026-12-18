import { Service, type Context } from "@deepseek-ai/cordis";
import type {} from "../../plugins/api";
import type {} from "../../plugins/status";
import type { TelemetrySubscriptionOptions, TelemetryTopics } from "./events";
import {
  normalizeCommunities,
  telemetryEmitter,
  type TelemetryEmitter,
} from "./emitter";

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
    const owner = "pluginOwner" in this.ctx ? this.ctx.pluginOwner : undefined;
    const status = owner ? this.ctx.reflect.get("pluginStatus") : undefined;
    return this.ctx.effect(() => {
      const communities = normalizeCommunities(options);
      const snapshot = communities
        ? { communities: [...communities] }
        : undefined;
      if (!owner || !status) {
        return this.emitter.subscribe(topic, listener, snapshot);
      }
      let active = false;
      let retired = false;
      let stopEmitter: (() => void) | undefined;
      let stopStatus: (() => void) | undefined;
      const dispose = () => {
        if (retired) return;
        retired = true;
        stopStatus?.();
        stopStatus = undefined;
        stopEmitter?.();
        stopEmitter = undefined;
      };
      const sync = () => {
        if (retired) return;
        if (status.isActive(owner.id, owner.revision)) {
          if (!active) {
            active = true;
            stopEmitter = this.emitter.subscribe(topic, listener, snapshot);
          }
        } else if (active) {
          dispose();
        }
      };
      const unsubscribeStatus = status.subscribe(sync);
      if (retired) unsubscribeStatus();
      else stopStatus = unsubscribeStatus;
      sync();
      return dispose;
    });
  }
}
