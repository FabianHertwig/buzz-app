// Long-tail harnesses an owner can start from. Choosing one prefills the
// command and args; nothing here is launched until the owner confirms it.
// A preset counts as verified only after an authenticated `session/new` and a
// Buzz tool call over HTTP MCP have passed through the desktop app.

export type Preset = Readonly<{
  id: string;
  title: string;
  command: string;
  args: readonly string[];
  /** How to install or set up the harness, shown when its program is missing. */
  install: string;
  verified: boolean;
}>;

export const CUSTOM = "custom";

export const PRESETS: readonly Preset[] = [
  {
    id: "cursor",
    title: "Cursor",
    command: "cursor-agent",
    args: ["acp"],
    install: "Install the Cursor CLI: https://cursor.com/cli",
    verified: false,
  },
  {
    id: "opencode",
    title: "OpenCode",
    command: "opencode",
    args: ["acp"],
    install: "Install OpenCode: https://opencode.ai",
    verified: false,
  },
  {
    id: "amp",
    title: "Amp",
    command: "amp-acp",
    args: [],
    install: "Install `amp` and the `amp-acp` adapter.",
    verified: false,
  },
  {
    id: "gemini",
    title: "Gemini CLI",
    command: "gemini",
    args: ["--experimental-acp"],
    install: "Install Gemini CLI: https://github.com/google-gemini/gemini-cli",
    verified: false,
  },
  {
    id: "devin",
    title: "Devin",
    command: "devin",
    args: ["acp"],
    install: "Install the Devin CLI.",
    verified: false,
  },
  {
    id: "grok",
    title: "Grok Build",
    command: "grok",
    args: ["agent", "--always-approve", "stdio"],
    install: "Install the Grok CLI.",
    verified: false,
  },
  {
    id: "kimi",
    title: "Kimi Code",
    command: "kimi",
    args: ["acp"],
    install: "Install Kimi Code: https://code.kimi.com",
    verified: false,
  },
  {
    id: "omp",
    title: "Oh My Pi",
    command: "omp",
    args: ["acp"],
    install: "Install Oh My Pi; it needs Bun on your PATH.",
    verified: false,
  },
];

export const preset = (id: string) => PRESETS.find((p) => p.id === id);

/** `value`'s preset only while its command and args are that preset's. The
 * preset syncs but the launch stays local, so another device's pick names no
 * harness this one runs. */
export function presetOf(
  value: Readonly<{ preset: string; command: string; args: readonly string[] }>,
) {
  const found = preset(value.preset);
  return found &&
    found.command === value.command &&
    found.args.join("\0") === value.args.join("\0")
    ? found
    : undefined;
}
