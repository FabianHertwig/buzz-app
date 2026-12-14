import type { RelaySession } from "../../features/relay/session";
import type { MarkdownImageOptions } from "../../features/markdown/image-options";
import { MAX_DOC_BYTES, parseDocUrl, type DocAddress } from "./model";
import { useDocsUi } from "./ui";
import readerStyles from "./DocsPage.module.css";

export function DocMarkdown({
  text,
  community,
  onOpen,
  session,
  images,
  openLink,
}: {
  text: string;
  community: string;
  onOpen(address: DocAddress): void;
  session: RelaySession;
  images?: MarkdownImageOptions | undefined;
  openLink?: ((url: string) => boolean) | undefined;
}) {
  const SafeMarkdown = useDocsUi().conversation.Markdown;
  return (
    <div className={readerStyles.markdown}>
      <SafeMarkdown
        content={text}
        maxLength={MAX_DOC_BYTES}
        scale="document"
        images={images}
        session={session}
        openLink={(url) => {
          const doc = parseDocUrl(url);
          if (doc?.community === community) {
            onOpen(doc);
            return true;
          }
          return openLink?.(url) ?? false;
        }}
      />
    </div>
  );
}
