// scheduled-check: run a periodic check on the daemon's scheduler.
// Every `everyMinutes` (option, default 5) the scheduler publishes `schedule/scheduled-check`; the
// plugin then looks at the agents and publishes `scheduled-check/report` with what it found.
// Outside this repository, import from "pimon/sdk" instead of the relative path.
import type { CoreEventMap, PimonPlugin } from "../../sdk/plugin.ts";

const ID = "scheduled-check";

const plugin: PimonPlugin = {
  name: "scheduled-check",
  apiVersion: 1,
  description: "Example: a periodic schedule and a reaction to it",
  start(ctx) {
    const everyMinutes = Number(ctx.options.everyMinutes ?? 5);
    ctx.events.reserveTopics([`${ID}/`]);

    // A person-level schedule (no `owner`): firing only publishes, it wakes no agent.
    ctx.events.scheduler.add({ id: ID, everyMinutes });

    ctx.events.subscribe(`schedule/${ID}`, (event) => {
      const fired = event.payload as unknown as CoreEventMap["schedule/<id>"];
      if (fired.owner !== null) return; // an agent's schedule with the same id is not ours
      const agents = ctx.agents.list();
      const waiting = agents.filter((agent) => agent.pendingPermissions.length > 0).map((agent) => agent.id);
      ctx.events.publish({
        topic: `${ID}/report`,
        source: ID,
        payload: { scheduled: fired.scheduled, agents: agents.length, waitingForPermission: waiting },
        causationId: event.id,
      });
    });

    return {
      // Schedules are saved to disk and outlive the plugin, so remove ours. Re-adding it on the next
      // start restarts the interval from then.
      stop() {
        ctx.events.scheduler.remove(ID);
      },
    };
  },
};

export default plugin;
