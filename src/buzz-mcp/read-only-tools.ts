/** Built-in tools that only read: they change nothing in Buzz or on the
 * relay. A caller can tell from `readOnlyHint` that calling one acted on
 * nothing. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "buzz_help",
  "agent_types",
  "agent_read",
  "team_read",
  "read",
  "channel_list",
  "channel_get",
  "workspace_list",
  "member_list",
  "users",
  "mem_get",
  "notes_get",
  "canvas_get",
  "interest_show",
  "interest_list",
  "watch_show",
  "watch_list",
  "wake_list",
  "plugin_list",
  "plugin_discover",
  "plugin_request_status",
]);
