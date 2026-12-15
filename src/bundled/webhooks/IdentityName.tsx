import { Avatar } from "../../shared/design-system/ui/Avatar";
import type { Identity } from "./integrations";
import styles from "./Webhooks.module.css";

/** An identity's avatar, squircle for an agent and round for a person, as
 * message rows draw them. Decorative: the name beside it is the label. */
export function IdentityAvatar({
  identity,
  size,
}: {
  identity: Identity;
  size: "tiny" | "small";
}) {
  return (
    <Avatar
      src={identity.picture}
      alt=""
      fallback={identity.name}
      size={size}
      shape={identity.agent ? "squircle" : "circle"}
    />
  );
}

/** An integration row's leading source-agent avatar, beside its name and hint. */
export function RowAvatar({ identity }: { identity: Identity }) {
  return (
    <span className={styles.rowAvatar}>
      <IdentityAvatar identity={identity} size="small" />
    </span>
  );
}

/** A small avatar and name, inline in a line of text. */
export function IdentityName({ identity }: { identity: Identity }) {
  return (
    <span className={styles.identity}>
      <IdentityAvatar identity={identity} size="tiny" />
      {identity.name}
    </span>
  );
}

/** "Yours", "Owner" with the owner's avatar and name, or "Unknown owner". */
export function OwnerName({
  viewer,
  owner,
  identity,
}: {
  viewer: string | undefined;
  owner: string | undefined;
  identity: (pubkey: string) => Identity;
}) {
  if (!owner) return "Unknown owner";
  if (owner === viewer) return "Yours";
  return (
    <>
      Owner <IdentityName identity={identity(owner)} />
    </>
  );
}
