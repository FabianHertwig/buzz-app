// A helper for a plugin's starts that may make room at the host's process
// limit (`HostProcessOptions.makeRoom`) only while someone waits on them.
import {
  PROCESS_LIMIT,
  type HostProcess,
  type HostProcessOptions,
} from "./service";

type MakeRoom = HostProcessOptions["makeRoom"];
type Start = (id: string, options?: HostProcessOptions) => Promise<HostProcess>;

/** Starts with `start`, making room whenever `room` gives the option. A
 * start the host refused at the limit before anyone waited on it is tried
 * again with room once someone does, unless that wait has already ended. */
export function startWithJoinedRoom(start: Start, room: () => MakeRoom): Start {
  return async (id, options) => {
    const wanted = room();
    if (wanted) return start(id, { ...options, makeRoom: wanted });
    try {
      return await start(id, options);
    } catch (error) {
      const joined = room();
      if (error !== PROCESS_LIMIT || !joined || joined.signal.aborted)
        throw error;
      return start(id, { ...options, makeRoom: joined });
    }
  };
}
