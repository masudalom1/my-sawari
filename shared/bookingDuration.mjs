// Keep in sync with the Operations frontend's utils/bookingDuration.mjs.
// Late return adds a billing day, never a day of vehicle occupancy.
export function bookingTimeMinutes(value) {
  const match = typeof value === "string" && value.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  if (minute > 59 || (match[3] ? hour < 1 || hour > 12 : hour > 23)) return null;
  if (match[3]) hour = hour % 12 + (match[3].toUpperCase() === "PM" ? 12 : 0);
  return hour * 60 + minute;
}

function calendarDay(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) value = value.toISOString().slice(0, 10);
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? date.getTime() : null;
}

function savedDayKey(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  if (typeof value !== "string") return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return calendarDay(value) !== null ? value : null;
  if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
  }
  return null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const EXTRA_DAY_GRACE_MS = 60 * 60 * 1000;

/**
 * Computes billable rental days using the Operation App rule: whole 24-hour
 * IST elapsed blocks plus one extra day once the remainder reaches 60 minutes.
 */
export function elapsedBookingDays({ fromDate, toDate, pickupTime = "08:00 AM", dropTime = "08:00 AM" }) {
  const from = savedDayKey(fromDate);
  const to = savedDayKey(toDate);
  if (from === null || to === null) return null;
  const start = bookingTimestamp(from, pickupTime);
  const end = bookingTimestamp(to, dropTime);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const diffMs = end - start;
  if (diffMs <= 0) return 1;
  const fullDays = Math.floor(diffMs / DAY_MS);
  const extraMs = diffMs - fullDays * DAY_MS;
  return Math.max(1, fullDays + (extraMs >= EXTRA_DAY_GRACE_MS ? 1 : 0));
}

// Booking dates are UTC day keys; pickup/drop wall-clock times are in India.
export function bookingTimestamp(date, time) {
  const day = calendarDay(date), minutes = bookingTimeMinutes(time);
  return day === null || minutes === null ? NaN : day + (minutes - 330) * 60000;
}

export function hasExtraRentalDay({ flexibleTime, dropTime }) {
  const drop = bookingTimeMinutes(dropTime);
  return flexibleTime === false && drop !== null && drop > 8 * 60;
}

// Keep edit adjustments tied to the agreed rental rate, not today's fleet price.
export function extraRentalDayChange(booking, proposed) {
  const days = Number(hasExtraRentalDay(proposed)) - Number(hasExtraRentalDay(booking));
  const rent = Number(booking.payment?.vehicleRent);
  const billedDays = Number(booking.totalDays);
  const savedRate = booking.payment?.rentalRate;
  const rate = savedRate != null && Number.isFinite(Number(savedRate)) && Number(savedRate) >= 0
    ? Number(savedRate)
    : booking.payment?.vehicleRent != null && Number.isFinite(rent) && rent >= 0 &&
      Number.isInteger(billedDays) && billedDays > 0 ? rent / billedDays : null;
  return { days, rate, amount: rate === null ? null : Math.round(days * rate * 100) / 100 };
}

export function bookingDuration({ fromDate, toDate, flexibleTime = false, pickupTime = "08:00 AM", dropTime = "08:00 AM" }) {
  const from = calendarDay(fromDate), to = calendarDay(toDate);
  const pickupMinutes = bookingTimeMinutes(pickupTime), dropMinutes = bookingTimeMinutes(dropTime);
  if (typeof flexibleTime !== "boolean" || from === null || to === null || to < from || pickupMinutes === null || dropMinutes === null) return null;
  if (to + dropMinutes * 60000 <= from + pickupMinutes * 60000) return null;
  const baseDays = Math.max(1, Math.round((to - from) / 86400000));
  const extraDays = hasExtraRentalDay({ flexibleTime, dropTime }) ? 1 : 0;
  return { baseDays, extraDays, days: baseDays + extraDays, pickupMinutes, dropMinutes };
}

function resolveEditScheduleDays({ booking, proposed, beforeFrom, beforeTo }) {
  const hasSavedFlexible = typeof booking?.flexibleTime === "boolean";
  const hasExplicitProposedFlexible = typeof proposed?.flexibleTime === "boolean";
  const explicitFlexibleMode = hasSavedFlexible || hasExplicitProposedFlexible;

  const datesChanged =
    calendarDay(beforeFrom) !== calendarDay(proposed?.fromDate) ||
    calendarDay(beforeTo) !== calendarDay(proposed?.toDate);
  const timesChanged =
    bookingTimeMinutes(booking?.pickupTime) !== bookingTimeMinutes(proposed?.pickupTime) ||
    bookingTimeMinutes(booking?.dropTime) !== bookingTimeMinutes(proposed?.dropTime);

  if (!explicitFlexibleMode) {
    return {
      beforeDays: elapsedBookingDays({
        fromDate: beforeFrom,
        toDate: beforeTo,
        pickupTime: booking?.pickupTime,
        dropTime: booking?.dropTime,
      }),
      afterDays: elapsedBookingDays({
        fromDate: proposed?.fromDate,
        toDate: proposed?.toDate,
        pickupTime: proposed?.pickupTime,
        dropTime: proposed?.dropTime,
      }),
      datesChanged,
      timesChanged,
      explicitFlexibleMode,
    };
  }

  const afterMode = hasExplicitProposedFlexible ? proposed.flexibleTime : booking.flexibleTime;
  const afterDuration = bookingDuration({
    fromDate: proposed?.fromDate,
    toDate: proposed?.toDate,
    pickupTime: proposed?.pickupTime,
    dropTime: proposed?.dropTime,
    flexibleTime: afterMode,
  });
  if (!afterDuration) return null;

  let afterDays = afterDuration.days;
  let beforeDays = null;
  if (hasSavedFlexible) {
    const beforeDuration = bookingDuration({
      fromDate: beforeFrom,
      toDate: beforeTo,
      pickupTime: booking?.pickupTime,
      dropTime: booking?.dropTime,
      flexibleTime: booking.flexibleTime,
    });
    const fallbackDays = Number(booking?.totalDays);
    beforeDays = beforeDuration
      ? beforeDuration.days
      : Number.isInteger(fallbackDays) && fallbackDays > 0 ? fallbackDays : null;
  } else if (!datesChanged && !timesChanged && afterMode === true) {
    const savedDays = Number(booking?.totalDays);
    beforeDays = Number.isInteger(savedDays) && savedDays > 0 ? savedDays : afterDays;
    afterDays = beforeDays;
  } else {
    beforeDays = elapsedBookingDays({
      fromDate: beforeFrom,
      toDate: beforeTo,
      pickupTime: booking?.pickupTime,
      dropTime: booking?.dropTime,
    });
  }
  return { beforeDays, afterDays, datesChanged, timesChanged, explicitFlexibleMode };
}

function resolveEditDailyRate({ booking, beforeDays, hasSavedFlexible, fleetRate, hasSavedVehicleRent }) {
  const savedRate = booking?.payment?.rentalRate;
  if (savedRate != null && Number.isFinite(Number(savedRate)) && Number(savedRate) >= 0) {
    return Number(savedRate);
  }
  const rent = Number(booking?.payment?.vehicleRent);
  if (hasSavedVehicleRent === false || booking?.payment?.vehicleRent == null || !Number.isFinite(rent) || rent < 0) {
    return null;
  }
  // When an Operation-App booking's saved totalDays drifted from its elapsed days,
  // recover the vehicle daily rate if rent / elapsedDays matches vehicle.pricePerDay.
  if (
    !hasSavedFlexible &&
    Number.isInteger(beforeDays) &&
    beforeDays > 0 &&
    Number.isFinite(fleetRate) &&
    fleetRate > 0 &&
    Math.abs(rent / beforeDays - fleetRate) < 0.01
  ) {
    return fleetRate;
  }
  const billedDays = Number(booking?.totalDays);
  if (Number.isInteger(billedDays) && billedDays > 0) return rent / billedDays;
  if (Number.isInteger(beforeDays) && beforeDays > 0) return rent / beforeDays;
  return null;
}

/**
 * Resolves total rental days and fare adjustment when editing/extending a booking.
 * - Bookings created with explicit flexibleTime keep Dashboard flexible/8:00 AM billing.
 * - Bookings without flexibleTime (Operation App / Customer App / historical) follow
 *   Operation App's 24h-block + 60m-grace elapsed day calculation when dates or times change.
 */
export function bookingRentalEditDelta(booking, proposed, options = {}) {
  const hasSavedFlexible = typeof booking?.flexibleTime === "boolean";
  const hasExplicitProposedFlexible = typeof proposed?.flexibleTime === "boolean";
  const beforeFrom = savedDayKey(booking?.fromDate);
  const beforeTo = savedDayKey(booking?.toDate);
  const afterFromMs = calendarDay(proposed?.fromDate);
  const afterToMs = calendarDay(proposed?.toDate);

  if (beforeFrom === null && proposed?.fromDate == null && proposed?.toDate == null) {
    const extra = extraRentalDayChange(booking, {
      flexibleTime: hasExplicitProposedFlexible ? proposed.flexibleTime : booking?.flexibleTime,
      dropTime: proposed?.dropTime,
    });
    return {
      ...extra,
      beforeDays: null,
      afterDays: null,
      datesChanged: false,
      timesChanged: false,
      explicitFlexibleMode: hasSavedFlexible || hasExplicitProposedFlexible,
    };
  }
  if (beforeFrom === null || beforeTo === null || afterFromMs === null || afterToMs === null) {
    return null;
  }

  const resolved = resolveEditScheduleDays({ booking, proposed, beforeFrom, beforeTo });
  if (!resolved || resolved.beforeDays === null || resolved.afterDays === null) return null;

  const days = resolved.afterDays - resolved.beforeDays;
  const fleetRate = Number(options?.vehiclePricePerDay ?? booking?.vehicleId?.pricePerDay);
  const rate = resolveEditDailyRate({
    booking,
    beforeDays: resolved.beforeDays,
    hasSavedFlexible,
    fleetRate,
    hasSavedVehicleRent: options?.hasSavedVehicleRent,
  });

  return {
    days,
    beforeDays: resolved.beforeDays,
    afterDays: resolved.afterDays,
    datesChanged: resolved.datesChanged,
    timesChanged: resolved.timesChanged,
    explicitFlexibleMode: resolved.explicitFlexibleMode,
    rate,
    amount: rate === null ? null : Math.round(days * rate * 100) / 100,
  };
}
