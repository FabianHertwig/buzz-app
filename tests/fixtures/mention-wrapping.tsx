import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MentionLabel } from "../../src/features/messages/ReferenceText";
import styles from "../../src/shared/InlineReference.module.css";
import "../../src/shared/styles/globals.css";

const avatar = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="green"/></svg>',
)}`;

// One width per pixel, so in any font some row ends right at each chip.
const widths = Array.from({ length: 240 }, (_, index) => 200 + index);

function Fixture() {
  return (
    <main>
      {widths.map((width) => (
        <p key={width} style={{ width, margin: 0 }}>
          you can start a solo chat, add teammate into the chat later.{" "}
          <span className={styles.link} data-mention-kind="person">
            <MentionLabel agent={false} label="ccroom" avatar={avatar} />
          </span>{" "}
          and{" "}
          <span className={styles.link} data-mention-kind="agent">
            <MentionLabel agent label="buzzbot" />
          </span>{" "}
          may need some native support
        </p>
      ))}
    </main>
  );
}
const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <StrictMode>
      <Fixture />
    </StrictMode>,
  );
