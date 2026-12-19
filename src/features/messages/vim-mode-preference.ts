import { devicePreference } from "./device-preference";

/** Device-local choice: native Vim editing inside the message composer. Off by default. */
export const vimModePreference = devicePreference(
  "buzz-composer-vim-mode.v1",
  "buzz-composer-vim-mode-changed",
);
export const {
  read: composerVimModePreference,
  usePreference: useComposerVimModePreference,
  set: setComposerVimModePreference,
} = vimModePreference;
