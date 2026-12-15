// Request-local calendar adapter. Never change process.env.TZ: concurrent
// reports can belong to browsers in different time zones.
const DAY = 86400000;
export function revenueCalendar(timeZone) {
  const formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const parts = value => {
    const date = new Date(value);
    if (!Number.isFinite(+date)) return null;
    return Object.fromEntries(formatter.formatToParts(date).filter(part => part.type !== "literal").map(part => [part.type, Number(part.value)]));
  };
  const key = p => p ? `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}` : "NaN-NaN-NaN";
  const toKey = value => key(parts(value));
  const wall = p => Date.UTC(p.year, p.month - 1, p.day, p.hour || 0, p.minute || 0, p.second || 0);
  const offset = epoch => wall(parts(epoch)) - Math.floor(epoch / 1000) * 1000;
  const instant = (year, month, day, hour = 0, minute = 0, second = 0, ms = 0) => {
    const target = Date.UTC(year, month, day, hour, minute, second, ms);
    const candidates = [...new Set([target - DAY * 2, target, target + DAY * 2].map(value => target - offset(value)))];
    const exact = candidates.filter(value => wall(parts(value)) === target - ms).sort((a, b) => a - b);
    if (exact.length) return new Date(exact[0]); // Date's earlier instant in a repeated hour
    // Date's compatible disambiguation moves nonexistent local times forward.
    const forward = candidates.map(value => ({ value, delta: wall(parts(value)) - (target - ms) }))
      .filter(item => item.delta >= 0).sort((a, b) => a.delta - b.delta || a.value - b.value);
    return new Date(forward[0]?.value ?? NaN);
  };
  // A report walks the same calendar once per vehicle. Cache only this
  // request's conversions, with a fixed bound for arbitrary custom ranges.
  const midnights = new Map(), steps = new Map();
  const remember = (cache, key, value) => { if (cache.size < 8192) cache.set(key, value); return value; };
  const keyToDate = value => {
    if (midnights.has(value)) return new Date(midnights.get(value));
    const [y, m, d] = value.split("-").map(Number);
    return new Date(remember(midnights, value, +instant(y, m - 1, d)));
  };
  const addDays = (value, n) => {
    const cacheKey = `${value}:${n}`;
    if (steps.has(cacheKey)) return steps.get(cacheKey);
    const [y, m, d] = value.split("-").map(Number);
    return remember(steps, cacheKey, toKey(instant(y, m - 1, d + n)));
  };
  const combineDateAndTime = (dateValue, timeValue) => {
    const date = new Date(dateValue);
    if (!timeValue || Number.isNaN(+date)) return date;
    const match = String(timeValue).match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
    if (!match) return date;
    let hours = Number(match[1]);
    if (match[3].toUpperCase() === "PM" && hours !== 12) hours += 12;
    if (match[3].toUpperCase() === "AM" && hours === 12) hours = 0;
    const p = parts(date);
    return instant(p.year, p.month - 1, p.day, hours, Number(match[2]));
  };
  return { toKey, keyToDate, addDays, combineDateAndTime,
    daysBetween: (a, b) => Math.round((keyToDate(b) - keyToDate(a)) / DAY),
    daysInMonth: (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate() };
}
