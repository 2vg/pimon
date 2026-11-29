/**
 * MQTT-style topic match: `+` is exactly one level, `#` (last level only) is that level and
 * everything below it, including nothing.
 */
export function topicMatches(pattern: string, topic: string): boolean {
  const want = pattern.split("/");
  const have = topic.split("/");
  for (let index = 0; index < want.length; index += 1) {
    const level = want[index];
    if (level === "#") return index === want.length - 1;
    if (index >= have.length) return false;
    if (level !== "+" && level !== have[index]) return false;
  }
  return want.length === have.length;
}

/** A valid subscription pattern: non-empty levels, `+` and `#` only as whole levels, `#` only last; no glob `*` (use `+`). */
export function isTopicPattern(pattern: string): boolean {
  const levels = pattern.split("/");
  return levels.every((level, index) =>
    level === "+" || (level === "#" ? index === levels.length - 1 : level.length > 0 && !/[+#*]/.test(level)),
  );
}
