# Webhooks

Shows messages posted by a community's integrations as cards, so an incident or alert is easy to scan.

## Getting started

1. When an integration posts a PagerDuty incident or a Datadog monitor alert, it appears as a card with its status, title and details.
2. Choose the card's title or one of its actions to open it at the source. Hover to see the destination.

Other integrations can post their own cards by describing a layout of headers, text, fields and actions.

## Which messages become cards

Only a message signed by an integration source: a profile that carries the `buzz:integration-source` tag and has a verified owner. The same data from anyone else, and any forwarded message, is shown as an ordinary message.

Cards read the message's signed `message-data` tag. Text is shown as text, and links must be `https` without embedded credentials.

## Channel subscriptions

Where the community runs a webhook gateway, a channel's header has a Webhooks button. It lists the integrations that post into the channel and lets a channel manager subscribe one, filter what it posts, or remove it.

A PagerDuty integration can be filtered by event, service, team and urgency. Any integration can be filtered with a custom expression.

## Creating a webhook

In the same communities, the Webhooks page creates a webhook for a provider such as PagerDuty or GitHub. Buzz registers a source agent that you own, then registers it with the gateway and shows the URL to paste into the provider. The page also lists the community's integrations and lets you delete your own.

Open a webhook you own and choose **Edit expressions** to change its message, message data, group ID, or caller-selected channel expression. Clear the message expression to use the gateway's default, or clear the group ID to post each delivery as a new message. The gateway sets the provider, delivery mode and group action at creation.

To replace a signing secret, set the new secret with the provider, then open your webhook and choose **Reset secret**. Saving replaces the old secret immediately.

Creating a webhook is opened with its keyboard shortcut (Create a webhook in Settings → Shortcuts), which shows the Webhooks page with the form open. It needs Buzz desktop and a community with a sign-in server, because the source agent is created there, on the server of the community it posts in.
