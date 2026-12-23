import type { ReactNode } from "react";
import { CaretRightIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import { OnboardingBack } from "./OnboardingBack";

/**
 * "I've used Buzz before": every way back to an existing identity, most
 * likely first, and none that makes a new one. Old Buzz's identity is listed
 * only once the folder check says it is here (`legacy` is `undefined` until
 * then, and the list waits, so a row never moves under a click). A backed-up
 * key comes back through Sign in, whose Welcome back offers the restore.
 */
export function FindAccount({
  legacy,
  busy,
  signingIn,
  error,
  onLegacy,
  canFindOnMac = false,
  lookupFailed = false,
  onSignIn,
  onImport,
  onBack,
  next,
}: {
  /** Old Buzz was used on this computer; `undefined` while still checking. */
  legacy: boolean | undefined;
  /** Old Buzz's identity is being saved: nothing else can start. */
  busy: boolean;
  /** A Builderlab sign-in is waiting on the browser. */
  signingIn: boolean;
  /** Why the last choice here failed. */
  error?: string | undefined;
  onLegacy: () => void;
  canFindOnMac?: boolean;
  /** The last check of this Mac failed, so its row offers to check again. */
  lookupFailed?: boolean;
  /** Absent in a build without a Builderlab sign-in. */
  onSignIn?: (() => void) | undefined;
  onImport: () => void;
  onBack: () => void;
  /** What first run does after this page, shown above its Back. */
  next?: ReactNode;
}) {
  return (
    <>
      <div>
        <h1
          id="welcome-title"
          tabIndex={-1}
          className="text-heading text-standard"
        >
          Let’s find your account
        </h1>
        <p className="mt-2 text-body text-subtle">
          Pick how you used Buzz before. None of these create a new identity.
        </p>
      </div>
      <LoadingRegion
        pending={legacy === undefined}
        label="Checking this computer…"
        statusVisibility="screen-reader"
      >
        {legacy !== undefined && (
          <div className="flex flex-col gap-2">
            {legacy && (
              <Choice
                primary
                label="Continue with your Buzz identity"
                description="Buzz was used on this computer before. Your computer may ask you to allow access."
                disabled={busy}
                onClick={onLegacy}
              />
            )}
            {onSignIn && (
              <Choice
                primary={!legacy}
                label={
                  legacy
                    ? "Sign in with Builderlab instead"
                    : "Sign in with Builderlab"
                }
                description={
                  legacy
                    ? "Signing in won’t remove the identity saved by old Buzz."
                    : "Use the email you signed in with before. If your identity was backed up, Buzz brings it back."
                }
                disabled={busy}
                returnFocus="sign-in"
                onClick={onSignIn}
              />
            )}
            {!legacy && canFindOnMac && (
              <Choice
                label={
                  lookupFailed
                    ? "Try again"
                    : "Find my Buzz identity on this Mac"
                }
                description="If you used Buzz here before, even if you deleted it, Buzz can check this Mac for it and use it to sign you in. Your Mac may ask you to allow access."
                disabled={busy}
                onClick={onLegacy}
              />
            )}
            <Choice
              label="Use my private key"
              description="Starts with nsec1. You can copy it from Settings → Identity on a device where you’re still signed in."
              disabled={busy}
              returnFocus="import"
              onClick={onImport}
            />
          </div>
        )}
      </LoadingRegion>
      {busy && <p role="status">Saving your identity securely…</p>}
      {signingIn && !busy && (
        <p role="status" className="text-body-sm text-subtle">
          Finish signing in in your browser, then come back here.
        </p>
      )}
      {error && (
        <p role="alert" className="text-body-sm text-danger">
          {error}
        </p>
      )}
      {next}
      <div data-onboarding-actions="">
        <OnboardingBack disabled={busy} onClick={onBack} />
      </div>
    </>
  );
}

/** One way back in: a full-width row, as Welcome back lists them. */
function Choice({
  label,
  primary = false,
  description,
  disabled,
  returnFocus,
  onClick,
}: {
  label: string;
  primary?: boolean;
  description: ReactNode;
  disabled: boolean;
  returnFocus?: string;
  onClick: () => void;
}) {
  if (primary)
    return (
      <div className="flex flex-col gap-2 mb-2">
        <Button
          variant="prominent"
          size="lg"
          disabled={disabled}
          data-return-focus={returnFocus}
          onClick={onClick}
        >
          {label}
        </Button>
        <p className="m-0 text-body-sm text-subtle">{description}</p>
      </div>
    );
  return (
    <Button
      shape="control"
      size="row"
      disabled={disabled}
      data-return-focus={returnFocus}
      onClick={onClick}
    >
      <span className="flex w-full items-center gap-3 py-2 text-left">
        <span className="min-w-0 flex-1 whitespace-normal">
          <span className="block text-label">{label}</span>
          <span className="block text-body-sm text-subtle">{description}</span>
        </span>
        <CaretRightIcon size={20} aria-hidden="true" />
      </span>
    </Button>
  );
}
