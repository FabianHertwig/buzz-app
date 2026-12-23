import { Button } from "../../shared/design-system/ui/Button";

/**
 * A sign-in that may be a returning user's reached an account with no key,
 * with none on this computer and no old Buzz identity to link: before any key
 * is made, say so and let them look elsewhere. Creating one is still allowed,
 * last and never the default.
 */
export function NoIdentity({
  email,
  onOtherEmail,
  onImport,
  onCreate,
}: {
  email?: string | undefined;
  /** Signs out of this account so another can sign in. */
  onOtherEmail: () => void;
  onImport: () => void;
  onCreate: () => void;
}) {
  return (
    <>
      <div>
        <h1
          id="welcome-title"
          tabIndex={-1}
          className="text-heading text-standard"
        >
          No Buzz identity on this account yet
        </h1>
        <p className="mt-2 text-body text-subtle">
          This Builderlab account doesn’t have a Buzz identity yet. If you’ve
          used Buzz before, your identity may be on another device or under a
          different email.
        </p>
        {email && (
          <p className="mt-2 break-words text-body-sm text-subtle">
            Signed in as {email}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-2">
        <Button variant="prominent" size="lg" onClick={onOtherEmail}>
          Try another email
        </Button>
        <Button size="lg" data-return-focus="import" onClick={onImport}>
          Use my private key
        </Button>
        <Button size="lg" variant="ghost" onClick={onCreate}>
          Create a new identity anyway
        </Button>
      </div>
    </>
  );
}
