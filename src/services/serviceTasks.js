import mongoose from "mongoose";
import ServiceTask from "../models/ServiceTask.js";
import Booking from "../models/booking.model.js";
import User from "../models/user.model.js";
import ApiError from "../utils/ApiError.js";
import { fleetReadScope } from "./fleetReadScope.js";
import { resolveRequestPermissions } from "./permissionResolver.js";
import { currentIndiaDate, parseIndiaDate } from "../utils/indiaDateRange.js";

const ACTIVE = ["pending", "assigned", "on_the_way", "reached"];
const LEADERS = ["SUPER_ADMIN", "ADMIN", "BRANCH_MANAGER", "OPERATIONS", "FLEET_MANAGER", "DRIVER_COORDINATOR"];
const MEMBER_FIELDS = "fullName mobileNumber role";
const TASK_FIELDS = "company booking bookingCode type customerName mobileNumber vehicleName vehicleNumber address landmark pickupCharge dropCharge scheduledAt status assignedTo assignedBy assignedAt startedAt startLocation reachedAt reachLocation completedAt completeLocation cancelledAt cancelledBy cancelReason createdAt updatedAt";
const id = value => /^[a-f\d]{24}$/i.test(String(value || ""));
const same = (a, b) => String(a?._id || a || "") === String(b?._id || b || "");
const literal = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const iso = value => value instanceof Date && Number.isFinite(+value) ? value.toISOString() : null;
const statusFilter = status => status === "all" ? {} : status === "active" ? { status: { $in: ACTIVE } } : status === "unassigned" ? { status: { $in: ACTIVE }, assignedTo: null } : status === "inProgress" ? { status: { $in: ["on_the_way", "reached"] } } : { status };
const sorts = { soonest: { scheduledAt: 1, _id: 1 }, latest: { scheduledAt: -1, _id: -1 }, newest: { createdAt: -1, _id: -1 } };
const mobileSorts = { completed: { completedAt: -1, _id: -1 }, cancelled: { cancelledAt: -1, _id: -1 }, all: { scheduledAt: -1, _id: -1 } };

async function context(req) {
  const access = await resolveRequestPermissions(req), scope = await fleetReadScope(req.user, "Pickup & Drop");
  const leader = LEADERS.includes(req.user.role), edit = access.effectivePermissions["page.pickupDrop.edit"] === true;
  return { ...scope, leader, edit, user: req.user, capabilities: { canViewAll: leader, canAssign: leader && edit, canUpdate: edit } };
}
function visibility(ctx) {
  return { ...ctx.records, ...(!ctx.leader ? { assignedTo: ctx.user._id } : {}) };
}
function parseQuery(query) {
  const allowed = ["view", "scope", "type", "status", "date", "fromDate", "toDate", "search", "assignedTo", "sort", "page", "limit"];
  if (Object.entries(query).some(([key, value]) => !allowed.includes(key) || typeof value !== "string")) throw new ApiError(400, "Invalid task filter.");
  const choose = (key, values, fallback) => { const value = query[key] || fallback; if (!values.includes(value)) throw new ApiError(400, `Invalid ${key}.`); return value; };
  const integer = (key, fallback, max) => { if (query[key] === undefined) return fallback; if (!/^\d+$/.test(query[key]) || +query[key] < 1 || +query[key] > max) throw new ApiError(400, `Invalid ${key}.`); return +query[key]; };
  const search = (query.search || "").trim();
  if (search.length > 100) throw new ApiError(400, "Search must contain at most 100 characters.");
  if (query.assignedTo && !id(query.assignedTo)) throw new ApiError(400, "Invalid team member.");
  const from = query.fromDate ? parseIndiaDate(query.fromDate, "From date") : null, to = query.toDate ? parseIndiaDate(query.toDate, "To date") : null;
  if (from && to && from > to) throw new ApiError(400, "From date must be before or equal to to date.");
  return { view: choose("view", ["mobile", "tracking"], "mobile"), scope: choose("scope", ["mine", "all"], "mine"), type: choose("type", ["all", "pickup", "drop"], "all"), status: choose("status", ["all", "active", "unassigned", "inProgress", ...ACTIVE, "completed", "cancelled"], "active"), date: choose("date", ["all", "today", "tomorrow"], "all"), sort: query.sort ? choose("sort", Object.keys(sorts), "soonest") : null, page: integer("page", 1, 100000), limit: Math.min(200, integer("limit", 100, Number.MAX_SAFE_INTEGER)), search, from, to, assignedTo: query.assignedTo };
}
async function taskBusiness(task, ctx) {
  // Super Admin can view the fleet, but must assign inside the selected task's business.
  if (ctx.user.role !== "SUPER_ADMIN") return ctx.user.businessName;
  const owner = await User.findById(task.company).select("businessName").lean();
  return owner?.businessName || null;
}
async function bookingFor(task, ctx) {
  const businessName = await taskBusiness(task, ctx);
  if (!businessName) return null;
  const owners = await User.distinct("_id", { businessName });
  return Booking.findOne({ _id: task.booking, company: { $in: owners } }).select("bookingCode status isDeleted fromDate toDate pickupTime dropTime destination pickupDropNotes").lean();
}
async function bookingsFor(tasks) {
  const taskOwners = await User.find({ _id: { $in: tasks.map(task => task.company) } }).select("businessName").lean();
  const businesses = [...new Set(taskOwners.map(owner => owner.businessName).filter(Boolean))];
  const owners = await User.find({ businessName: { $in: businesses } }).select("businessName").lean();
  const businessByOwner = new Map(owners.map(owner => [String(owner._id), owner.businessName]));
  const bookings = await Booking.find({ _id: { $in: tasks.map(task => task.booking) }, company: { $in: owners.map(owner => owner._id) } }).select("company bookingCode status isDeleted fromDate toDate pickupTime dropTime destination pickupDropNotes").lean();
  const byId = new Map(bookings.map(booking => [String(booking._id), booking]));
  return tasks.map(task => { const booking = byId.get(String(task.booking)); return booking && businessByOwner.get(String(booking.company)) === businessByOwner.get(String(task.company)) ? booking : null; });
}
function dto(task, ctx, booking = undefined) {
  const own = same(task.assignedTo, ctx.user._id), eligible = booking !== null && !booking?.isDeleted && booking?.status !== "cancelled";
  const member = value => value ? { _id: String(value._id || value), fullName: value.fullName || "", mobileNumber: value.mobileNumber || "", role: value.role || "" } : null;
  return {
    id: String(task._id), bookingId: String(task.booking), bookingCode: task.bookingCode || "", type: task.type, status: task.status,
    customerName: task.customerName || "", mobileNumber: task.mobileNumber || "", vehicleName: task.vehicleName || "", vehicleNumber: task.vehicleNumber || "", address: task.address || "", landmark: task.landmark || "",
    pickupCharge: Number.isFinite(task.pickupCharge) ? task.pickupCharge : null, dropCharge: Number.isFinite(task.dropCharge) ? task.dropCharge : null,
    ...Object.fromEntries(["scheduledAt", "assignedAt", "startedAt", "reachedAt", "completedAt", "cancelledAt", "createdAt", "updatedAt"].map(key => [key, iso(task[key])])),
    assignedTo: member(task.assignedTo || task._assignedTo), assignedBy: member(task.assignedBy || task._assignedBy), cancelledBy: member(task.cancelledBy || task._cancelledBy),
    startLocation: task.startLocation || "", reachLocation: task.reachLocation || "", completeLocation: task.completeLocation || "", cancelReason: task.cancelReason || "",
    allowedActions: { assign: eligible && ctx.capabilities.canAssign && ["pending", "assigned"].includes(task.status), start: eligible && ctx.edit && own && ["pending", "assigned"].includes(task.status), reach: eligible && ctx.edit && own && task.status === "on_the_way", complete: eligible && ctx.edit && own && task.status === "reached" },
    ...(booking !== undefined ? { booking: booking ? { reference: booking.bookingCode || "", status: booking.status, pickupDate: iso(booking.fromDate), pickupTime: booking.pickupTime || "", returnDate: iso(booking.toDate), returnTime: booking.dropTime || "", destination: booking.destination || "", notes: booking.pickupDropNotes || "" } : null, warnings: !booking ? ["The associated booking is unavailable; task changes are disabled."] : booking.isDeleted || booking.status === "cancelled" ? ["The associated booking is deleted or cancelled; task changes are disabled."] : [] } : {}),
  };
}
async function populateTasks(tasks, ctx) {
  for (const task of Array.isArray(tasks) ? tasks : [tasks]) for (const key of ["assignedTo", "assignedBy", "cancelledBy"]) task[`_${key}`] = task[key];
  return ServiceTask.populate(tasks, ["assignedTo", "assignedBy", "cancelledBy"].map(path => ({ path, select: MEMBER_FIELDS, match: ctx.users })));
}
export async function listServiceTasks(req) {
  const ctx = await context(req), q = parseQuery(req.query), effectiveScope = q.scope === "all" && ctx.leader ? "all" : "mine";
  const base = { ...ctx.records, ...(effectiveScope === "mine" ? { assignedTo: ctx.user._id } : {}) };
  const today = parseIndiaDate(currentIndiaDate(), "Today"), tomorrow = new Date(+today + 86400000), nextDay = new Date(+tomorrow + 86400000);
  const filter = { ...base, ...statusFilter(effectiveScope === "mine" && q.status === "unassigned" ? "active" : q.status) };
  if (q.type !== "all") filter.type = q.type;
  if (q.assignedTo && effectiveScope === "all") filter.$and = [{ assignedTo: new mongoose.Types.ObjectId(q.assignedTo) }];
  if (q.date !== "all") filter.scheduledAt = { $gte: q.date === "today" ? today : tomorrow, $lt: q.date === "today" ? tomorrow : nextDay };
  if (q.from || q.to) filter.scheduledAt = { ...filter.scheduledAt, ...(q.from ? { $gte: new Date(Math.max(+(filter.scheduledAt?.$gte || q.from), +q.from)) } : {}), ...(q.to ? { $lt: new Date(Math.min(+(filter.scheduledAt?.$lt || new Date(+q.to + 86400000)), +q.to + 86400000)) } : {}) };
  if (q.search) {
    const regex = new RegExp(literal(q.search), "i"), plate = q.search.replace(/[\s-]/g, "");
    filter.$or = ["customerName", "mobileNumber", "vehicleName", "vehicleNumber", "bookingCode", "address", "landmark"].map(field => ({ [field]: regex }));
    if (plate) filter.$or.push({ vehicleNumber: new RegExp([...plate].map(literal).join("[\\s-]*"), "i") });
  }
  const countsFilter = { total: {}, active: statusFilter("active"), unassigned: statusFilter("unassigned"), completed: statusFilter("completed"), cancelled: statusFilter("cancelled"), inProgress: statusFilter("inProgress"), today: { scheduledAt: { $gte: today, $lt: tomorrow } }, tomorrow: { scheduledAt: { $gte: tomorrow, $lt: nextDay } } };
  const [tasks, total, counts] = await Promise.all([
    ServiceTask.find(filter).select(TASK_FIELDS).sort(q.sort ? sorts[q.sort] : mobileSorts[q.status] || sorts.soonest).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    ServiceTask.countDocuments(filter),
    // The website keeps global scope totals. Existing mobile counts continue
    // to include its selected task type, as in the supplied list controller.
    ServiceTask.aggregate([{ $match: { ...base, ...(q.view !== "tracking" && q.type !== "all" ? { type: q.type } : {}) } }, { $facet: { ...Object.fromEntries(Object.entries(countsFilter).map(([key, match]) => [key, [{ $match: match }, { $count: "value" }]])),
      _assignees: [{ $match: { assignedTo: { $ne: null } } }, { $group: { _id: "$assignedTo" } }, { $lookup: { from: User.collection.name, localField: "_id", foreignField: "_id", as: "member", pipeline: [{ $match: ctx.users }, { $project: { fullName: 1 } }] } }, { $unwind: "$member" }, { $project: { _id: 1, fullName: "$member.fullName" } }, { $sort: { fullName: 1, _id: 1 } }, { $limit: 200 }],
    } }]),
  ]);
  const [, bookings] = await Promise.all([populateTasks(tasks, ctx), bookingsFor(tasks)]);
  const data = tasks.map((task, index) => dto(task, ctx, bookings[index]));
  const totalPages = Math.max(1, Math.ceil(total / q.limit));
  return { success: true, data, scope: effectiveScope, capabilities: ctx.capabilities, assignees: (counts[0]?._assignees || []).map(member => ({ id: String(member._id), name: member.fullName })), counts: Object.fromEntries(Object.keys(countsFilter).map(key => [key, counts[0]?.[key]?.[0]?.value || 0])), pagination: { page: q.page, limit: q.limit, total, totalPages, pages: totalPages, hasMore: q.page < totalPages } };
}
async function loadTask(req, ctx) {
  if (!id(req.params.id)) throw new ApiError(400, "Invalid task id.");
  const task = await ServiceTask.findOne({ _id: req.params.id, ...visibility(ctx) }).select(TASK_FIELDS).lean();
  if (!task) throw new ApiError(404, "Task not found.");
  return task;
}
export async function serviceTaskDetails(req) {
  const ctx = await context(req), task = await loadTask(req, ctx), booking = await bookingFor(task, ctx);
  await populateTasks(task, ctx);
  return { success: true, data: dto(task, ctx, booking), capabilities: ctx.capabilities };
}
export async function serviceTasksForBookings(req) {
  const ctx = await context(req);
  if (Object.entries(req.query).some(([key, value]) => !["bookingIds", "type"].includes(key) || typeof value !== "string")) throw new ApiError(400, "Invalid booking task query.");
  if (req.query.bookingIds !== undefined && typeof req.query.bookingIds !== "string") throw new ApiError(400, "Booking IDs must be a comma-separated list.");
  // Preserve the supplied mobile handler's default drop type, 100-booking
  // bound, invalid-ID handling and booking-ID -> task-card response shape.
  const ids = [...new Set((req.query.bookingIds || "").split(",").map(value => value.trim()).filter(id).slice(0, 100))];
  if (!ids.length) return { success: true, data: {} };
  const type = req.query.type === "pickup" ? "pickup" : "drop";
  const tasks = await ServiceTask.find({ ...visibility(ctx), booking: { $in: ids }, type }).select(TASK_FIELDS).sort({ _id: 1 }).lean();
  const [, bookings] = await Promise.all([populateTasks(tasks, ctx), bookingsFor(tasks)]);
  return { success: true, data: Object.fromEntries(tasks.map((task, index) => [String(task.booking), dto(task, ctx, bookings[index])])) };
}
export async function serviceTeamMembers(req) {
  const ctx = await context(req);
  if (!ctx.capabilities.canAssign) throw new ApiError(403, "Only authorized team leaders can assign tasks.");
  if (!id(req.query.taskId)) throw new ApiError(400, "A valid task id is required.");
  const task = await loadTask({ params: { id: req.query.taskId } }, ctx), businessName = await taskBusiness(task, ctx);
  if (!businessName) throw new ApiError(409, "The task's business is unavailable.");
  const search = req.query.search || "", page = Number(req.query.page || 1);
  if (typeof search !== "string" || search.length > 100 || !Number.isInteger(page) || page < 1 || page > 100000) throw new ApiError(400, "Invalid team member search.");
  const filter = { businessName, accountStatus: "ACTIVE", deletedAt: null, ...(search.trim() ? { $or: ["fullName", "mobileNumber"].map(field => ({ [field]: new RegExp(literal(search.trim()), "i") })) } : {}) };
  const [members, total] = await Promise.all([User.find(filter).select(MEMBER_FIELDS).sort({ fullName: 1, _id: 1 }).skip((page - 1) * 50).limit(50).lean(), User.countDocuments(filter)]);
  return { success: true, data: members.map(member => ({ _id: String(member._id), fullName: member.fullName, mobileNumber: member.mobileNumber, role: member.role })), pagination: { page, total, hasMore: page * 50 < total } };
}
export async function changeServiceTask(req, operation) {
  const ctx = await context(req), task = await loadTask(req, ctx);
  const booking = await bookingFor(task, ctx);
  if (!booking || booking.isDeleted || booking.status === "cancelled") throw new ApiError(409, "The associated booking is unavailable, deleted or cancelled.");
  const body = req.body || {}, allowed = operation === "assign" ? ["assignedTo", "scheduledAt", "expectedUpdatedAt"] : ["locationName", "expectedUpdatedAt"];
  if (Object.keys(body).some(key => !allowed.includes(key))) throw new ApiError(400, "Unsupported task change.");
  if (body.expectedUpdatedAt !== undefined && (typeof body.expectedUpdatedAt !== "string" || body.expectedUpdatedAt !== iso(task.updatedAt))) throw new ApiError(409, "This task changed. Refresh before trying again.");
  let update;
  if (operation === "assign") {
    if (!ctx.capabilities.canAssign) throw new ApiError(403, "Only authorized team leaders can assign tasks.");
    if (!["pending", "assigned"].includes(task.status)) throw new ApiError(409, "Trip already started. It can't be reassigned now.");
    if (!id(body.assignedTo)) throw new ApiError(400, "Please select a team member.");
    const member = await User.findOne({ _id: body.assignedTo, businessName: await taskBusiness(task, ctx), accountStatus: "ACTIVE", deletedAt: null }).select("_id").lean();
    if (!member) throw new ApiError(404, "Team member not found.");
    const scheduledAt = body.scheduledAt === undefined ? task.scheduledAt : typeof body.scheduledAt === "string" && /(?:Z|[+-]\d{2}:\d{2})$/.test(body.scheduledAt) ? new Date(body.scheduledAt) : null;
    if (!(scheduledAt instanceof Date) || !Number.isFinite(+scheduledAt)) throw new ApiError(400, "Invalid reach time. Include an explicit timezone.");
    if (body.scheduledAt !== undefined) parseIndiaDate(body.scheduledAt.slice(0, 10), "Reach date");
    if (task.status === "assigned" && same(task.assignedTo, member._id) && +task.scheduledAt === +scheduledAt) {
      await populateTasks(task, ctx);
      return { response: { success: true, message: "Assignment is already up to date.", data: dto(task, ctx, booking) }, notify: false };
    }
    update = { assignedTo: member._id, assignedBy: ctx.user._id, assignedAt: new Date(), status: "assigned", scheduledAt };
  } else {
    if (!ctx.edit || !same(task.assignedTo, ctx.user._id)) throw new ApiError(403, "Only the assigned team member can update this task.");
    const steps = { start: [["assigned", "pending"], "on_the_way", "startedAt", "startLocation"], reach: [["on_the_way"], "reached", "reachedAt", "reachLocation"], complete: [["reached"], "completed", "completedAt", "completeLocation"] };
    const step = steps[operation];
    if (!step || !step[0].includes(task.status)) throw new ApiError(409, "This task changed or the action is out of sequence. Refresh the task.");
    if (body.locationName !== undefined && (typeof body.locationName !== "string" || body.locationName.trim().length > 300)) throw new ApiError(400, "Location must contain at most 300 characters.");
    update = { status: step[1], [step[2]]: new Date(), [step[3]]: (body.locationName || "").trim() };
  }
  // Compare the actual read version even for legacy callers without a version.
  // Assignment/start races cannot reset progress or send a second notification.
  update.updatedAt = new Date(Math.max(Date.now(), task.updatedAt ? +task.updatedAt + 1 : 0));
  const updated = await ServiceTask.findOneAndUpdate({ _id: task._id, ...visibility(ctx), status: task.status, assignedTo: task.assignedTo || null, updatedAt: Object.hasOwn(task, "updatedAt") ? task.updatedAt : { $exists: false } }, { $set: update }, { returnDocument: "after", timestamps: false, runValidators: true }).select(TASK_FIELDS).lean();
  if (!updated) throw new ApiError(409, "This task changed. Refresh before trying again.");
  await populateTasks(updated, ctx);
  return { response: { success: true, message: operation === "assign" ? "Team member assigned." : "Task updated.", data: dto(updated, ctx, booking) }, notify: operation === "assign" };
}
