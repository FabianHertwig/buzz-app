import { createContext, type ReactNode } from "react";
import { SelectedMentionContext } from "./selected-mention-context";
import type { MentionRecipient } from "./mention-draft";
import type { ComposerToken } from "./composer-token";
import { UsersIcon } from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { ContextNotice } from "../../shared/design-system/ui/ContextNotice";

/** Host-only: absent in workflows, edits and non-channel composers. */
type EveryoneChoice = {
  token: ComposerToken;
  detail: string;
  disabled?: string | undefined;
  insert(): boolean;
};
export const EveryoneComposer = createContext<EveryoneChoice | undefined>(
  undefined,
);

export function ComposerMentionProviders({
  everyone,
  recipients,
  children,
}: {
  everyone: EveryoneChoice | undefined;
  recipients: readonly MentionRecipient[];
  children: ReactNode;
}) {
  return (
    <EveryoneComposer.Provider value={everyone}>
      <SelectedMentionContext.Provider value={recipients}>
        {children}
      </SelectedMentionContext.Provider>
    </EveryoneComposer.Provider>
  );
}

export const matchesEveryone = (query: string) => {
  const needle = query.trim().toLowerCase();
  return (
    !!needle &&
    ["everyone", "all", "channels", "here"].some((word) =>
      word.startsWith(needle),
    )
  );
};
export function EveryoneAvatar() {
  return (
    <Avatar
      alt=""
      fallback="Everyone"
      size="default"
      shape="circle"
      fallbackContent={<UsersIcon />}
    />
  );
}
export function EveryoneConsequence({ detail }: { detail: string }) {
  return (
    <ContextNotice icon={<UsersIcon size={16} />}>
      This {detail.charAt(0).toLowerCase() + detail.slice(1)}
    </ContextNotice>
  );
}
