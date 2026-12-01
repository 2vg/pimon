// Shared core constants kept in one place to prevent drift across daemon/, host/, events/ and cli/.

/** Names Windows refuses as file or directory names (case-insensitive, with or without extension). */
export const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i;

/** Valid Pi/pimon thinking levels. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(THINKING_LEVELS);

/** Single-segment routes under `/plugins/<name>/` reserved for daemon plugin controls. */
export const RESERVED_PLUGIN_ROUTE_SEGMENTS: ReadonlySet<string> = new Set(["enable", "disable", "reload"]);

/**
 * Topics only the daemon publishes: agent lifecycle, the bus itself, state changes, schedules,
 * timers, outside sources and peer bridges. Plugins reserve their own on top (`EventApi.reserveTopics`).
 */
export const CORE_RESERVED_TOPICS: readonly string[] = [
  "agent/",
  "bus/",
  "state/",
  "schedule/",
  "timer/",
  "source/",
  "webhook/",
  "peer/",
];
