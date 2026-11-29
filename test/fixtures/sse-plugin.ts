// A plugin serving SSE routes, for the daemon's stream handling: `/quiet` sends nothing (the
// headers alone must arrive), `/stream` sends one event with a newline in its name, then ticks
// until the client leaves, `/throws` fails inside `sse()`. `sse.state` counts closed streams.
import type { PimonPlugin } from "../../sdk/plugin.ts";

const plugin = {
  name: "sse",
  apiVersion: 1,
  start(ctx) {
    let closed = 0;
    let open = 0;
    const track = (signal: AbortSignal, timer?: ReturnType<typeof setInterval>) => {
      open += 1;
      signal.addEventListener("abort", () => {
        clearInterval(timer);
        open -= 1;
        closed += 1;
      });
    };
    ctx.http.route("GET", "/quiet", () => ({ sse: (_send, signal) => track(signal) }), { auth: "admin" });
    ctx.http.route(
      "GET",
      "/stream",
      () => ({
        sse: (send, signal) => {
          send({ hello: 1 }, "greet\nevil: x");
          track(signal, setInterval(() => send({ tick: Date.now() }), 20));
        },
      }),
      { auth: "admin" },
    );
    ctx.http.route(
      "GET",
      "/throws",
      () => ({
        sse: () => {
          throw new Error("sse broke");
        },
      }),
      { auth: "admin" },
    );
    ctx.rpc.handle("sse.state", () => ({ open, closed }));
    return {};
  },
} satisfies PimonPlugin;

export default plugin;
