import { runtimePerformance } from "../developer/runtime-performance";

const refilter = "view.refilter";
const observed = "view.observed";

export function noteRefilter(retained: number, localWrites: number) {
  runtimePerformance.tally(refilter, "calls");
  runtimePerformance.tally(refilter, "retained", retained);
  runtimePerformance.tally(refilter, "localWrites", localWrites);
  runtimePerformance.tallyMax(refilter, "maxRetained", retained);
  runtimePerformance.tallyMax(refilter, "maxLocalWrites", localWrites);
}

export function noteObservedBatch(
  incoming: number,
  matched: number,
  refiltered: boolean,
) {
  runtimePerformance.tally(observed, "batches");
  runtimePerformance.tally(observed, "events", incoming);
  runtimePerformance.tally(observed, "matched", matched);
  runtimePerformance.tallyMax(observed, "maxBatch", incoming);
  runtimePerformance.tallyMax(observed, "maxMatched", matched);
  if (matched) runtimePerformance.tally(observed, "matchedBatches");
  else
    runtimePerformance.tally(
      observed,
      refiltered ? "unmatched.refilter" : "unmatched.skip",
    );
}
