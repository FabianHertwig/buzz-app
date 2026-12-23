import { useContext } from "react";
import type { ComposerToolProps } from "../../features/conversation/contracts";
import { InsertTeamContext } from "../../features/conversation/insert-team";
import { MentionCompletion, QuietMentionCompletion } from "./MentionCompletion";
import { mentionQuery, quietMentionQuery } from "./mention-query";
import type { PluginModule } from "../../plugins/api";
import { MENTION_END_KEYS } from "../../features/messages/mention-draft";
import { MentionPicker } from "./MentionPicker";
import { FolderCompletion, folderQuery } from "./FolderCompletion";
import { SkillCompletion, skillQuery } from "./SkillCompletion";

export const inject = ["conversation"];
function MentionTool({
  session,
  scope,
  channelId,
  disabled,
  insertMention,
  insertMentions,
  inviteAgents,
  audience,
  focus,
  compact,
}: ComposerToolProps) {
  // A host that draws no team chips tags the members one by one.
  const insertTeam = useContext(InsertTeamContext);
  return (
    <MentionPicker
      session={session}
      scope={scope}
      channelId={channelId}
      disabled={disabled}
      inviteAgents={inviteAgents}
      audience={audience}
      select={insertMention}
      selectTeam={insertTeam ?? insertMentions}
      focusDraft={focus}
      compact={compact}
    />
  );
}

export const apply: PluginModule["apply"] = (ctx) => {
  ctx.conversation.registerCompletion({
    id: "typeahead",
    title: "Mention",
    order: -10,
    endKeys: MENTION_END_KEYS,
    style: "mention",
    match: ({ text, start }) =>
      quietMentionQuery(text, start) ? null : mentionQuery(text, start),
    component: MentionCompletion,
  });
  ctx.conversation.registerCompletion({
    id: "quiet",
    title: "Name without notifying",
    order: -10,
    endKeys: MENTION_END_KEYS,
    style: "mention",
    match: ({ text, start }) => quietMentionQuery(text, start),
    component: QuietMentionCompletion,
  });
  ctx.conversation.registerCompletion({
    id: "folders",
    title: "Folders",
    endKeys: MENTION_END_KEYS,
    style: "mention",
    match: ({ text, start }) => folderQuery(text, start),
    component: FolderCompletion,
  });
  ctx.conversation.registerCompletion({
    id: "skills",
    title: "Skills",
    endKeys: MENTION_END_KEYS,
    style: "mention",
    match: ({ text, start }) => skillQuery(text, start),
    component: SkillCompletion,
  });
  ctx.conversation.registerTool({
    id: "picker",
    title: "Mentions",
    // With the recipients at the row's start, which never folds.
    order: -100,
    component: MentionTool,
  });
};
