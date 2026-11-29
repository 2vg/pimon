// Five-field cron (minute hour day-of-month month day-of-week) in the daemon's local time.
// Fields take `*`, numbers, `a-b`, `a,b`, and `/step` on `*` or a range. Day-of-week is 0-6 with 7
// also Sunday. As in classic cron, when both day fields are restricted a day matching either runs.

interface Field {
  values: Set<number>;
  any: boolean;
}

const RANGES: Array<[number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function parseField(text: string, [min, max]: [number, number], name: string): Field {
  const values = new Set<number>();
  // Plain digits only: Number() would also take "", "1e1" and "0x10".
  const int = (token: string | undefined) => (token !== undefined && /^\d+$/.test(token) ? Number(token) : NaN);
  for (const part of text.split(",")) {
    const pieces = part.split("/");
    const [range, stepText] = pieces;
    const step = stepText === undefined ? 1 : int(stepText);
    if (pieces.length > 2 || !Number.isInteger(step) || step < 1) throw new Error(`Bad step in cron ${name}: ${part}`);
    let from = min;
    let to = max;
    if (range !== "*") {
      const bounds = range!.split("-");
      if (bounds.length > 2) throw new Error(`Bad cron ${name}: ${part}`);
      from = int(bounds[0]);
      to = bounds.length === 2 ? int(bounds[1]) : stepText === undefined ? from : max;
    }
    if (![from, to].every((n) => Number.isInteger(n) && n >= min && n <= max) || from > to) {
      throw new Error(`Bad cron ${name}: ${part}`);
    }
    for (let n = from; n <= to; n += step) values.add(n);
  }
  return { values, any: text === "*" };
}

export function parseCron(expression: string): (date: Date) => boolean {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`Cron needs 5 fields: ${expression}`);
  const names = ["minute", "hour", "day of month", "month", "day of week"];
  const [minute, hour, dom, month, dow] = parts.map((part, i) =>
    parseField(part, RANGES[i]!, names[i]!),
  ) as [Field, Field, Field, Field, Field];
  if (dow.values.has(7)) dow.values.add(0);
  return (date) => {
    if (!minute.values.has(date.getMinutes())) return false;
    if (!hour.values.has(date.getHours())) return false;
    if (!month.values.has(date.getMonth() + 1)) return false;
    const domHit = dom.values.has(date.getDate());
    const dowHit = dow.values.has(date.getDay());
    if (dom.any || dow.any) return domHit && dowHit;
    return domHit || dowHit;
  };
}
