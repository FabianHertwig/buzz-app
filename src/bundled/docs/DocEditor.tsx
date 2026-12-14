import type { DocumentEditorHandle } from "../../plugins/author";
import { DOCUMENT_DRAFT_LENGTH } from "../../features/markdown/document-profile";
import {
  DocumentEditor,
  type HostDocumentEditorProps,
} from "../../features/messages/DocumentEditor";

export type DocEditorHandle = DocumentEditorHandle;
export function DocEditor(props: Omit<HostDocumentEditorProps, "maxLength">) {
  return (
    <DocumentEditor
      {...props}
      maxLength={DOCUMENT_DRAFT_LENGTH}
      allowOversizedDraft
      label="Doc body"
      placeholder="Write your doc…"
    />
  );
}
