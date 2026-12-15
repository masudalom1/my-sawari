// Financial calculation body is retained from the browser engine. Parity tests
// compare it against that independent legacy oracle across time zones.
import { revenueCalendar } from "./revenueCalendar.js";
export function createRevenueReportEngine(timeZone, now = new Date()) {
const calendar = revenueCalendar(timeZone);
// The legacy report arithmetic runs on date-filtered, scoped database inputs.
//
// HOW EACH NUMBER IS DEFINED
//   Earned          sum of non-refund payment amounts recorded (createdAt) in the range
//   Refunds         sum of payments with type "refund"
//   Net revenue     earned - refunds
//   Collected       money actually collected against those payments (see collectedOf)
//   To collect      earned - collected, per payment, never below zero
//   Days on fleet   calendar days the vehicle existed in the range, up to today
//   Service days    days touched by a maintenance record (not cancelled)
//   Target          pricePerDay x days on fleet  (a month is walked day by day, so it is
//                   automatically x28 / x29 / x30 / x31). Optionally leaves service days out.
//   Profit / loss   net revenue - target
//   Booked days     days covered by bookings in the range, up to today
//   Upcoming days   booked days in the range that are still in the future
//   Booking value   booking amount spread evenly over the booking's days
//   Utilisation     booked days / (days on fleet - service days)

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAILY_POINTS = 400;
const METHODS = ["cash", "phonepe", "gpay", "razorpay"];
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const { toKey, addDays, daysBetween, daysInMonth, combineDateAndTime } = calendar;
function* eachDay(fromKey, toKeyInclusive) {
  for (let k = fromKey; k <= toKeyInclusive; k = addDays(k, 1)) yield k;
}
const bucketOf = (key, groupBy) => groupBy === "year" ? key.slice(0, 4) : groupBy === "month" ? key.slice(0, 7) : key;
const bucketLength = (bucket, groupBy) => {
  if (groupBy === "year") { const y = Number(bucket); return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 366 : 365; }
  if (groupBy === "month") { const [y, m] = bucket.split("-").map(Number); return daysInMonth(y, m); }
  return 1;
};

// ---------------------------------------------------------------- payment helpers
/** Money actually collected for one payment. Adjust here if your collect flow differs. */
function collectedOf(p) {
  const amount = Number(p.amount) || 0;
  if (Array.isArray(p.collectionHistory) && p.collectionHistory.length) {
    return Math.min(p.collectionHistory.reduce((s, e) => s + (Number(e.amount) || 0), 0), amount);
  }
  if (p.isCollected) return amount;
  return Math.min((Number(p.collectedAmount) || 0) + (Number(p.collectedPhonePe) || 0), amount);
}

/** Amount of a payment. Mixed payments sometimes store only the breakdown, so fall back to its total. */
function paymentAmount(p) {
  const amount = Number(p.amount) || 0;
  if (amount > 0) return amount;
  const b = p.paymentBreakdown || {};
  return (Number(b.cash) || 0) + (Number(b.phonePe) || 0) +
    (Number(b.gpay) || 0) + (Number(b.razorpay) || 0);
}

/**
 * Split one payment across cash / PhonePe / GPay / Razorpay.
 * - Uses paymentBreakdown when it has values (mixed payments).
 * - Any part of the amount not covered by the breakdown goes to "unspecified",
 *   so the split always adds up to the payment amount.
 * - Single-method payments put the whole amount on that method.
 */
function methodSplit(p, amount) {
  const split = { cash: 0, phonepe: 0, gpay: 0, razorpay: 0, unspecified: 0 };
  const b = p.paymentBreakdown || {};
  const cash = Number(b.cash) || 0;
  const phonepe = Number(b.phonePe) || 0;
  const gpay = Number(b.gpay) || 0;
  const razorpay = Number(b.razorpay) || 0;
  const covered = cash + phonepe + gpay + razorpay;

  if (covered > 0) {
    split.cash = cash;
    split.phonepe = phonepe;
    split.gpay = gpay;
    split.razorpay = razorpay;
    if (amount > covered) split.unspecified = amount - covered;
    return split;
  }

  const key = METHODS.includes(p.paymentMethod) ? p.paymentMethod : "unspecified";
  split[key] = amount;
  return split;
}

/** A payment counts as mixed when marked "mixed" or when money came in on more than one channel. */
function isMixedPayment(p, split) {
  if (p.paymentMethod === "mixed") return true;
  return [split.cash, split.phonepe, split.gpay, split.razorpay].filter((v) => v > 0).length > 1;
}

/** Fallback when no payment snapshot exists. Change the field names to match booking.payment. */
function bookingAmountFromBooking(b) {
  const p = b.payment || {};
  return Number(p.totalAmount ?? p.total ?? p.bookingAmount ?? p.amount ?? 0) || 0;
}

const guessCategory = (name = "") =>
  /hunter|avenis|ntorq|activa|splendor|pulsar|classic|scooty|jupiter/i.test(name) ? "bike" : "car";

// ---------------------------------------------------------------- normalise API data
function normalizeData({ vehicles = [], payments = [], bookings = [], maintenances = [], bookingSnapshots = new Map(), vehicleSnapshots = [] }) {
  const vehicleMap = new Map();
  for (const v of vehicles) {
    const id = String(v._id);
    vehicleMap.set(id, {
      id,
      name: v.vehicleName || "Unnamed vehicle",
      plate: v.vehicleNumber || "",
      image: v.image || null,
      category: v.category === "car" || v.category === "bike" ? v.category : guessCategory(v.vehicleName),
      vehicleType: v.vehicleType || "",
      pricePerDay: Number(v.pricePerDay) || 0,
      currentStatus: v.status,
      createdKey: v.createdAt ? toKey(v.createdAt) : null,
      removed: false,
    });
  }

  const ensureVehicle = (id, snapshot) => {
    if (!id) return null;
    if (!vehicleMap.has(id)) {
      // vehicle was deleted: keep its revenue, but it has no target
      vehicleMap.set(id, {
        id,
        name: snapshot?.vehicleName || "Removed vehicle",
        plate: snapshot?.vehicleNumber || "",
        image: null,
        category: guessCategory(snapshot?.vehicleName),
        vehicleType: "",
        pricePerDay: 0,
        currentStatus: null,
        createdKey: null,
        removed: true,
      });
    }
    return id;
  };

  const normPayments = [];
  const snapshots = new Map(bookingSnapshots); // bookingId -> latest bookingAmount snapshot
  for (const p of payments) {
    const vid = ensureVehicle(
      p.vehicleId ? String(p.vehicleId) : p.vehicle?.vehicleId ? String(p.vehicle.vehicleId) : null,
      p.vehicle,
    );
    if (!vid) continue;
    const date = new Date(p.createdAt);
    if (Number.isNaN(date.getTime())) continue;
    const amount = paymentAmount(p);
    const isRefund = p.type === "refund";
    const collected = isRefund ? 0 : collectedOf({ ...p, amount });
    const split = methodSplit(p, amount);

    normPayments.push({
      id: String(p._id),
      vehicleId: vid,
      date,
      dayKey: toKey(date),
      type: p.type,
      method: p.paymentMethod || "cash",
      isMixed: isMixedPayment(p, split),
      amount,
      collected,
      pending: isRefund ? 0 : Math.max(amount - collected, 0),
      isRefund,
      split,
      bookingId: p.bookingId ? String(p.bookingId) : null,
      customerName: p.customer?.fullName || "",
      note: p.note || "",
      upiLast4: p.upiLast4 || [],
    });

    if (p.bookingId && p.booking) {
      const k = String(p.bookingId);
      const prev = snapshots.get(k);
      if (!prev || date >= prev.at) snapshots.set(k, { at: date, amount: Number(p.booking.bookingAmount) || 0 });
    }
  }

  for (const snapshot of vehicleSnapshots) ensureVehicle(snapshot.vehicleId, snapshot);

  // Bookings come from /bookings/import (cancelled ones are already excluded there).
  const normBookings = [];
  for (const b of bookings) {
    const vid = ensureVehicle(String(b.vehicleId?._id || b.vehicleId || ""), {
      vehicleName: b.vehicleName,
      vehicleNumber: b.vehicleNumber,
    });
    if (!vid) continue;
    const start = combineDateAndTime(b.fromDate, b.pickupTime);
    const end = combineDateAndTime(b.toDate, b.dropTime);
    if (Number.isNaN(start.getTime())) continue;

    const totalDays =
      Number(b.totalDays) > 0
        ? Math.round(Number(b.totalDays))
        : Number.isNaN(end.getTime())
          ? 1
          : Math.max(1, Math.ceil((end - start) / DAY_MS));

    const id = String(b._id);
    normBookings.push({
      id,
      vehicleId: vid,
      code: b.bookingCode || "",
      customerName: b.customerName || "",
      mobileNumber: b.mobileNumber || "",
      start,
      end,
      startKey: toKey(start),
      totalDays,
      amount: snapshots.get(id)?.amount || bookingAmountFromBooking(b),
      status: b.status,
    });
  }

  // Maintenance -> set of service day keys per vehicle
  const serviceDays = new Map();
  for (const m of maintenances) {
    if (!m || m.status === "Cancelled") continue;
    const vid = String(m.vehicle?._id || m.vehicle || "");
    const start = new Date(m.startDate);
    const end = new Date(m.endDate);
    if (!vid || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) continue;
    if (!serviceDays.has(vid)) serviceDays.set(vid, new Set());
    const set = serviceDays.get(vid);
    for (const d of eachDay(toKey(start), toKey(new Date(end.getTime() - 1)))) set.add(d);
  }

  return { vehicles: [...vehicleMap.values()], payments: normPayments, bookings: normBookings, serviceDays };
}

// ---------------------------------------------------------------- report
const emptyTotals = () => ({
  gross: 0,
  refunds: 0,
  collected: 0,
  pending: 0,
  expected: 0,
  fleetDays: 0,
  serviceDays: 0,
  bookedDays: 0,
  upcomingDays: 0,
  bookingValue: 0,
  bookingsCount: 0,
  paymentsCount: 0,
});

function finalize(t) {
  const net = t.gross - t.refunds;
  const profitLoss = net - t.expected;
  const availableDays = Math.max(t.fleetDays - t.serviceDays, 0);
  return {
    gross: r2(t.gross),
    refunds: r2(t.refunds),
    net: r2(net),
    collected: r2(t.collected),
    pending: r2(t.pending),
    collectionRate: t.gross > 0 ? r2((t.collected / t.gross) * 100) : null,
    expected: r2(t.expected),
    profitLoss: r2(profitLoss),
    achievement: t.expected > 0 ? r2((net / t.expected) * 100) : null,
    status: t.expected <= 0 ? "no_target" : profitLoss >= 0 ? "profit" : "loss",
    fleetDays: t.fleetDays,
    serviceDays: t.serviceDays,
    availableDays,
    bookedDays: t.bookedDays,
    upcomingDays: t.upcomingDays,
    idleDays: Math.max(availableDays - t.bookedDays, 0),
    utilization: availableDays > 0 ? r2(Math.min((t.bookedDays / availableDays) * 100, 100)) : 0,
    avgPerDay: t.fleetDays > 0 ? r2(net / t.fleetDays) : 0,
    bookingValue: r2(t.bookingValue),
    bookingsCount: t.bookingsCount,
    paymentsCount: t.paymentsCount,
  };
}

/**
 * @param data   output of normalizeData
 * @param opts   { from, to, groupBy, vehicleId?, excludeServiceFromTarget?, withDetails? }
 */
function buildReport(data, opts) {
  const { from, to, vehicleId = null, excludeServiceFromTarget = false, withDetails = false } = opts;
  const fromKey = from <= to ? from : to;
  const toKeyIncl = from <= to ? to : from;
  const todayKey = toKey(now);
  const totalDays = daysBetween(fromKey, toKeyIncl) + 1;
  let groupBy = opts.groupBy || "day";
  if (groupBy === "day" && totalDays > MAX_DAILY_POINTS) groupBy = "month";

  const vehicles = vehicleId ? data.vehicles.filter((v) => v.id === vehicleId) : data.vehicles;
  const inScope = new Set(vehicles.map((v) => v.id));

  const buckets = new Map();
  const bucket = (key) => {
    if (!buckets.has(key)) buckets.set(key, { key, ...emptyTotals() });
    return buckets.get(key);
  };
  for (const d of eachDay(fromKey, toKeyIncl)) bucket(bucketOf(d, groupBy));

  const stats = new Map(vehicles.map((v) => [v.id, emptyTotals()]));
  const methods = { cash: 0, phonepe: 0, gpay: 0, razorpay: 0, unspecified: 0 };
  const mixed = { count: 0, amount: 0 };
  const types = {};
  const paidByBooking = new Map();
  const paymentRows = [];

  // payments
  for (const p of data.payments) {
    if (!inScope.has(p.vehicleId) || p.dayKey < fromKey || p.dayKey > toKeyIncl) continue;
    const s = stats.get(p.vehicleId);
    const b = bucket(bucketOf(p.dayKey, groupBy));
    s.paymentsCount++;
    b.paymentsCount++;
    types[p.type] = (types[p.type] || 0) + p.amount;
    if (p.isRefund) {
      s.refunds += p.amount;
      b.refunds += p.amount;
    } else {
      s.gross += p.amount;
      b.gross += p.amount;
      s.collected += p.collected;
      b.collected += p.collected;
      s.pending += p.pending;
      b.pending += p.pending;
      for (const k of Object.keys(p.split)) methods[k] += p.split[k];
      if (p.isMixed) {
        mixed.count++;
        mixed.amount += p.amount;
      }
    }
    if (p.bookingId) paidByBooking.set(p.bookingId, (paidByBooking.get(p.bookingId) || 0) + (p.isRefund ? -p.amount : p.amount));
    if (withDetails) paymentRows.push(p);
  }

  // bookings
  const bookingRows = [];
  for (const bk of data.bookings) {
    if (!inScope.has(bk.vehicleId)) continue;
    const lastKey = addDays(bk.startKey, bk.totalDays - 1);
    if (lastKey < fromKey || bk.startKey > toKeyIncl) continue;

    const s = stats.get(bk.vehicleId);
    const perDay = bk.totalDays ? bk.amount / bk.totalDays : 0;
    const first = bk.startKey < fromKey ? fromKey : bk.startKey;
    const last = lastKey > toKeyIncl ? toKeyIncl : lastKey;
    let inRange = 0;
    for (const d of eachDay(first, last)) {
      inRange++;
      const b = bucket(bucketOf(d, groupBy));
      if (d > todayKey) {
        s.upcomingDays++;
        b.upcomingDays++;
      } else {
        s.bookedDays++;
        b.bookedDays++;
      }
      s.bookingValue += perDay;
      b.bookingValue += perDay;
    }
    s.bookingsCount++;
    bucket(bucketOf(first, groupBy)).bookingsCount++;

    if (withDetails) {
      bookingRows.push({
        ...bk,
        daysInRange: inRange,
        valueInRange: r2(perDay * inRange),
        paidInRange: r2(paidByBooking.get(bk.id) || 0),
      });
    }
  }

  // target + fleet / service days (never counts future days)
  const lastCountable = toKeyIncl < todayKey ? toKeyIncl : todayKey;
  const windows = vehicles
    .filter((v) => !v.removed)
    .map((v) => ({
      s: stats.get(v.id),
      a: v.createdKey && v.createdKey > fromKey ? v.createdKey : fromKey,
      price: v.pricePerDay,
      service: data.serviceDays.get(v.id),
    }));
  if (fromKey <= lastCountable) {
    for (const d of eachDay(fromKey, lastCountable)) {
      const b = bucket(bucketOf(d, groupBy));
      for (const w of windows) {
        if (d < w.a) continue;
        const inService = !!w.service?.has(d);
        w.s.fleetDays++;
        b.fleetDays++;
        if (inService) {
          w.s.serviceDays++;
          b.serviceDays++;
        }
        if (!(inService && excludeServiceFromTarget)) {
          w.s.expected += w.price;
          b.expected += w.price;
        }
      }
    }
  }

  // output
  const vehicleRows = vehicles.map((v) => ({ ...v, ...finalize(stats.get(v.id)) }));
  const grand = emptyTotals();
  for (const t of stats.values()) for (const k of Object.keys(grand)) grand[k] += t[k];

  const single = vehicleId && vehicles[0] ? vehicles[0] : null;
  const trend = [...buckets.values()]
    .sort((a, b) => (a.key < b.key ? -1 : 1))
    .map((b) => ({
      key: b.key,
      ...finalize(b),
      ...(single ? { fullTarget: r2(single.pricePerDay * bucketLength(b.key, groupBy)) } : {}),
    }));

  return {
    range: { from: fromKey, to: toKeyIncl, today: todayKey, groupBy, days: totalDays },
    summary: {
      ...finalize(grand),
      fleet: {
        total: vehicleRows.length,
        profit: vehicleRows.filter((v) => v.status === "profit").length,
        loss: vehicleRows.filter((v) => v.status === "loss").length,
        noTarget: vehicleRows.filter((v) => v.status === "no_target").length,
      },
      methods: Object.fromEntries(Object.entries(methods).map(([k, v]) => [k, r2(v)])),
      totalUpi: r2(methods.gpay + methods.phonepe + methods.razorpay),
      mixed: { count: mixed.count, amount: r2(mixed.amount) },
      types: Object.fromEntries(Object.entries(types).map(([k, v]) => [k, r2(v)])),
    },
    trend,
    vehicles: vehicleRows,
    ...(withDetails
      ? {
          payments: paymentRows.sort((a, b) => b.date - a.date),
          bookings: bookingRows.sort((a, b) => b.start - a.start),
        }
      : {}),
  };
}
return { normalizeData, buildReport };
}
