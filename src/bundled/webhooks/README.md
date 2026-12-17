# Webhooks

Shows messages posted by a community's integrations as cards, so an incident or alert is easy to scan.

## Getting started

1. When an integration posts a PagerDuty incident or a Datadog monitor alert, it appears as a card with its status, title and details.
2. Choose the card's title or one of its actions to open it at the source. Hover to see the destination.

Other integrations can post their own cards by describing a layout of headers, text, fields and actions.

## Action buttons

A `card-layout` with `"version": "2"` can put a button in an `actions` block, next to its links. The item has a `label`, `"type": "button"` and an `action` with an `id` and an object `payload`:

```json
{
  "type": "button",
  "label": "Acknowledge",
  "action": {
    "id": "pagerduty.incident.acknowledge",
    "payload": { "incidentId": "PABC123" }
  }
}
```

Buzz writes the button's text itself from the action, such as **Acknowledge**, and shows the button only when the card has a single header and its `reference` is the button's incident, so a card can't name one operation or incident and submit another. The `label` is not shown, and a button whose action Buzz can't describe is left out. Buzz describes `pagerduty.incident.acknowledge` and `pagerduty.incident.resolve`, each with a payload of only an `incidentId`.

Choosing the button sends the action to the sign-in server of the community the card is in, as the person who chose it. The server decides whether that action is allowed and runs it with their own connection to the provider. The card shows whether it was applied, and links to where to connect an account when one is missing.

The PagerDuty preset shows **Acknowledge** on a triggered incident and **Resolve** on an acknowledged one. A webhook created earlier keeps its message data expression; edit it to add the buttons. Buttons need Buzz desktop and a community whose own sign-in server offers actions; elsewhere they are shown disabled or report that actions aren't available. If Buzz can't tell whether an action was applied, it says so rather than suggesting another try.

## Which messages become cards

Only a message signed by an integration source: a profile that carries the `buzz:integration-source` tag and has a verified owner. The same data from anyone else, and any forwarded message, is shown as an ordinary message.

Cards read the message's signed `message-data` tag. Text is shown as text, and links must be `https` without embedded credentials.

## Channel subscriptions

Where the community runs a webhook gateway, a channel's header has a Webhooks button. It lists the integrations that post into the channel and lets a channel manager subscribe one, filter what it posts, or remove it.

A PagerDuty integration can be filtered by event, service, team and urgency. Any integration can be filtered with a custom expression.

## Creating a webhook

In the same communities, the Webhooks page creates a webhook for a provider such as PagerDuty or GitHub. Buzz registers a source agent that you own, then registers it with the gateway and shows the URL to paste into the provider. The page also lists the community's integrations and lets you delete your own.

Under **Advanced formatting**, enter a **Message data expression** to preview the card. Choose **Edit sample payload** to try your own JSON. For GitHub, enter the `X-GitHub-Event` header value in **GitHub event name**. The preview combines it with the payload’s `action` when present, so `pull_request` and `opened` give `event.type` the value `pull_request.opened`. The preview runs locally, keeps the sample out of the webhook settings and disables links and action buttons.

Two more expressions are optional, and you can set them at creation or edit them later:

- **Mentions expression** evaluates to a list of pubkeys, each a 64-character hex key or an `npub`, for example `payload.mentions`. The gateway adds a mention tag for each one, up to 50, so those people are notified. Edits of an earlier message do not notify again. Put the readable `@username` in the message text as well.
- **Thread key expression** evaluates to a group key, for example `payload.thread_group_key`. When it is not empty, the delivery is posted as a thread reply under the message that group key created, even when the webhook updates its original message. The reply joins no group. If that group does not exist or has expired, the delivery is skipped.

Open a webhook you own and choose **Edit expressions** to change its message, message data, group ID, mentions, thread key, or caller-selected channel expression. Clear the message expression to use the gateway's default, clear the group ID to post each delivery as a new message, or clear the mentions or thread key to turn it off. The gateway sets the provider, delivery mode and group action at creation.

To replace a signing secret, set the new secret with the provider, then open your webhook and choose **Reset secret**. Saving replaces the old secret immediately.

Creating a webhook is opened with its keyboard shortcut (Create a webhook in Settings → Shortcuts), which shows the Webhooks page with the form open. It needs Buzz desktop and a community with a sign-in server, because the source agent is created there, on the server of the community it posts in.
