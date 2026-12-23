import { MicrophoneIcon } from "../../shared/design-system/icons";
import type { PluginModule } from "../../plugins/api";
import type { ComposerToolProps } from "../../features/conversation/contracts";
import { VoiceCapture } from "./VoiceCapture";
import { VoiceNoteCard } from "./VoiceNoteCard";
import { isVoiceNoteAttachment } from "./audio";
import { IconButton } from "../../shared/design-system/ui/IconButton";

export const inject = ["conversation"];
export const apply: PluginModule["apply"] = (ctx) => {
  // The recorder takes over the composer until the note is kept or dropped.
  const record = ({
    capture,
    focus,
  }: Pick<ComposerToolProps, "capture" | "focus">) =>
    capture?.(({ accept, cancel }) => (
      <VoiceCapture
        accept={(recording) => {
          const accepted = accept(recording);
          if (accepted) focus();
          return accepted;
        }}
        cancel={() => {
          cancel();
          focus();
        }}
      />
    ));
  ctx.conversation.registerTool({
    id: "recorder",
    title: "Voice Notes",
    // After the host's formatting (-20), before issues and other plugins.
    order: -15,
    component: ({ session, disabled, capture, focus }) =>
      session.attachments && capture ? (
        <IconButton
          type="button"
          size="sm"
          aria-label="Record voice note"
          title="Record voice note"
          disabled={disabled}
          onClick={() => record({ capture, focus })}
          icon={<MicrophoneIcon size={16} aria-hidden="true" />}
        />
      ) : null,
    menuComponent: ({ session, disabled, capture, focus, Row }) =>
      session.attachments && capture ? (
        <Row
          label="Voice note"
          icon={<MicrophoneIcon size={16} aria-hidden="true" />}
          disabled={disabled}
          onSelect={() => record({ capture, focus })}
        />
      ) : null,
  });
  ctx.conversation.registerAttachment({
    id: "player",
    title: "Voice note",
    matches: (attachment) =>
      attachment.voiceNote === true ||
      isVoiceNoteAttachment({
        m: attachment.mime ?? "",
        filename: attachment.name ?? "",
      }),
    component: ({ attachment, source, onRemove, size }) => (
      <VoiceNoteCard
        size={size === "small" ? size : undefined}
        source={source}
        downloadName={attachment.name ?? ""}
        {...(attachment.duration === undefined
          ? {}
          : { duration: attachment.duration })}
        {...(attachment.waveform ? { waveform: attachment.waveform } : {})}
        {...(onRemove ? { onRemove } : {})}
      />
    ),
  });
};
