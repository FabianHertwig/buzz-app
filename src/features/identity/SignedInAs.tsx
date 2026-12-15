import type { ReactNode } from "react";
import { abbreviatedPublicKey } from "../../shared/identity/public-key";

/**
 * Who Buzz is acting as, where a missing community or an invite request may
 * mean the wrong identity: the name (an email or profile name, when known)
 * and the same short key Settings → Identity shows, so the two can be
 * compared. `hint` follows as the next step.
 */
export function SignedInAs({
  viewer,
  name,
  hint,
}: {
  /** The hex key on this device. */
  viewer: string;
  name?: string | undefined;
  /** What to try if this isn't the expected identity, with its action. */
  hint?: ReactNode;
}) {
  const key = abbreviatedPublicKey(viewer);
  const label = name?.trim();
  return (
    <div className="flex flex-col gap-1 text-left">
      <p className="m-0 break-words text-body-sm text-subtle">
        Signed in as {label && <span className="text-standard">{label}</span>}
        {label && key && " · "}
        {key && <span className="text-mono">{key}</span>}
      </p>
      {hint && <p className="m-0 text-body-sm text-subtle">{hint}</p>}
    </div>
  );
}
