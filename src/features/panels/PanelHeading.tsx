import { createContext, type ReactNode, useContext } from "react";

/** Whether the panel is shown in an inline sheet with a fixed header. */
export const PanelHeadingContext = createContext(false);

export function usePanelHeading() {
  return useContext(PanelHeadingContext);
}

/** Marks the heading that sits beneath the sheet's fixed actions. */
export function PanelHeading({
  children,
  withLabel = false,
}: {
  children: ReactNode;
  withLabel?: boolean;
}) {
  return (
    <div data-panel-content-heading={withLabel ? "with-label" : ""}>
      {children}
    </div>
  );
}
