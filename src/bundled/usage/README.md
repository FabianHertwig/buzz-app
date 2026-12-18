# Usage

Estimates what your agents' Claude Code, Codex and goose sessions on this computer cost, from each harness's own session files: the cost a harness records, or else its token counts at each provider's published API prices, from [genai-prices](https://github.com/pydantic/genai-prices). It is a best-effort estimate, not your bill.

A timer's or watch's turn leaves no conversation behind, so this app keeps a record of the session each one starts: its id and start time only, Usage on or off. While Usage is on, it also keeps which timer or watch it was, for **By routine**. Claude Code, goose and Pi turns run while Usage was off are counted in the totals, and under Other in **By routine**, which shows only once a session in the period has its timer or watch. Codex turns run while Usage was off are not counted: Codex keeps no transcript of them.

An agent set to one session per community runs its timers and watches in that shared session, so **By routine** shows their cost under Other. The total is still right.

Claude Code, Codex and goose sessions already read are kept on this computer, so Usage opens only what changed since. A Claude Code session stays counted for a year after its transcript is deleted. Signing out or clearing the cache removes them.

## Getting started

1. Open **Settings → Usage**, under Plugins.
2. Choose **Today**, **Last 7 days**, **Last 30 days**, **Last 3 months** or **Custom** dates, and an agent or harness to narrow it down. Each period is compared with as many days just before it; periods longer than a month chart by week.
3. Select a session to open its conversation, or an agent to open it in Agents.
4. While Usage is on, today's total shows beside Send in the composer, read again every 10 seconds while an agent here works and soon after each turn ends. Select it to see each agent's share; **Open Usage** opens this page. Hosted agents and agents on another device aren't counted.
5. Turn on **Warn when a thread passes a budget** at the bottom of the page and set a dollar budget ($10 by default). Once your agents here have spent that much in one thread, counting the last 30 days, a notice above that thread's composer suggests continuing in a fresh thread. It never stops an agent. **Dismiss** hides it for that thread on this device. The total counts each session in the thread or channel where it started, so a session that spans several conversations counts only in its first.
