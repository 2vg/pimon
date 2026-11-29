// event-reactor: react to Core bus events with plain code, no LLM involved.
// Every completed agent turn bumps a counter in shared bus state (`state/event-reactor/turns`) and
// publishes a derived event, `event-reactor/turn-counted`, that rules or other plugins can react to.
// Outside this repository, import from "pimon/sdk" instead of the relative path.
import type { CoreEventMap, PimonPlugin } from "../../sdk/plugin.ts";

const STATE_KEY = "event-reactor/turns";

const plugin: PimonPlugin = {
  name: "event-reactor",
  apiVersion: 1,
  description: "Example: counts completed turns and publishes a derived event",
  start(ctx) {
    // Only this plugin may publish its topics; agents' `bus_publish` cannot fake them.
    ctx.events.reserveTopics(["event-reactor/"]);

    ctx.events.subscribe("agent/turn/completed", (event) => {
      const { agentId } = event.payload as unknown as CoreEventMap["agent/turn/completed"];
      const total = (Number(ctx.events.state.get(STATE_KEY)) || 0) + 1;
      // State is saved to disk and survives restarts; each change publishes `state/<key>`.
      ctx.events.state.set(STATE_KEY, total);
      ctx.events.publish({
        topic: "event-reactor/turn-counted",
        source: "event-reactor",
        payload: { agentId, total },
        // Keeps the chain: rules woken by the original turn do not loop on this event.
        causationId: event.id,
        hop: event.hop + 1,
        ...(event.chain ? { chain: event.chain } : {}),
      });
    });

    // The subscription and the topic reservation are removed automatically on stop.
    return {};
  },
};

export default plugin;
