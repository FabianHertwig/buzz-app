import type { ReactNode } from "react";

/** The choice's two buttons, shared by first run and the open app. */
export const KEEP_IDENTITY = "Keep this computer’s identity";
export const SWITCH_IDENTITY = "Switch to my account’s identity";

/**
 * What keeping or switching identities means, in what people can reach:
 * switching is setup's replace step, which takes this computer's key off the
 * device and restarts into the account's, so what this key reaches here stops
 * showing until its private key, or its own backup, brings it back.
 */
export function SwitchConsequences({
  backedUp,
  keepSignsOut,
  children,
}: {
  /** This computer's key has a confirmed backup. */
  backedUp: boolean;
  /** Keeping also leaves the account just signed in to (first run). */
  keepSignsOut?: boolean;
  /** Ways to save this computer's key, shown when it has no backup. */
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 text-body text-subtle">
      <p className="m-0">
        Keeping this computer’s identity keeps the communities, channels and
        agents you can reach here
        {keepSignsOut
          ? ", and signs you out of the account you just used."
          : "."}
      </p>
      <p className="m-0">
        Switching restarts Buzz with your account’s identity. Communities tied
        to this computer’s identity stop showing.{" "}
        {backedUp
          ? "This computer’s identity is backed up, so you can bring it back later by signing in to the account it’s backed up to."
          : "You can only come back to this computer’s identity if you’ve saved its private key."}
      </p>
      {!backedUp && (
        <>
          <p className="m-0">
            Buzz can’t confirm a backup of this computer’s identity. Copy its
            private key first and keep it somewhere safe.
          </p>
          {children}
        </>
      )}
    </div>
  );
}
