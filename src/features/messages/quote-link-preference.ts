import { devicePreference } from "./device-preference";

/** Device-local choice: a quote starts with a link to its message. On by default. */
export const quoteLinkPreference = devicePreference(
  "buzz-quote-include-link.v1",
  "buzz-quote-include-link-changed",
  true,
);
export const {
  read: quoteIncludesLink,
  usePreference: useQuoteIncludesLink,
  set: setQuoteIncludesLink,
} = quoteLinkPreference;
