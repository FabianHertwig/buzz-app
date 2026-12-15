# Bitties

Give an agent a pixel avatar drawn from its name.

## Getting started

Bitties comes with Buzz and is off by default. Turn it on in **Settings → Plugins → Manage plugins**.

1. Create an agent, or open an agent's **Change avatar**, and choose the **Bitties** tab in the avatar picker.
2. The Bitty follows the name as you type. **Shuffle** picks a random one, the lock keeps the current one through renames, and the strip offers twelve more for the same name.
3. Save. The Bitty is uploaded as an ordinary image, so later renames don't change it and it stays if you turn this plugin off.

Turn Bitties off again in **Settings → Plugins → Manage plugins** to remove the tab.

---

Bitties are an original grammar of front-facing, mirror-symmetric pixel busts on a 12 × 12 grid; no catalog art. This plugin is the first consumer of `ctx.agents.registerAvatarSource`. See `AgentAvatarSource` in `@buzz/author` for its contract.
