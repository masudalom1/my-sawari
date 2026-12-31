import mongoose from "mongoose";
import User from "./user.model.js";
import { LEAD_FIELD_ALIASES, LEAD_SALES_ROLE, LEAD_OBJECTIONS, LEAD_NEXT_ACTIONS, LEAD_NOT_CLOSING_REASONS } from "../../shared/leadManagement.mjs";
import { nullableLeadText, normalizeLeadChoice, normalizeLeadPhone, indiaLeadTime, leadCalendarDays } from "../../shared/leadValidation.mjs";

const textFields = ["customerName", "vehicleName", "conversationSummary", "strategyForClosing", "effortsToday", "whatsappMessage", "remarksFeedback", "feedbackBy", "campaignName", "externalContactId"];
const choiceFields = ["source", "status", "priority", "residents", "whatsapp", "objections", "nextActionItem", "reasonNotClosedToday", "reasonForDealLoss"];

// Mongoose runs validators together, but one transaction allows one operation at
// a time. Checks that share a session therefore wait for each other.
const checks = new WeakMap();
function inTurn(session, check) {
  if (!session) return check();
  const result = (checks.get(session) || Promise.resolve()).then(check);
  checks.set(session, result.catch(() => {}));
  return result;
}

export function configureLeadContract(schema) {
  // Aliases give the Sheet/API contract its names without renaming fields used by bookings.
  for (const [alias, field] of Object.entries(LEAD_FIELD_ALIASES)) schema.alias(field, alias);
  schema.set("toJSON", { virtuals: true });
  schema.set("toObject", { virtuals: true });
  schema.set("optimisticConcurrency", true);
  for (const field of textFields) { schema.path(field).default(null); schema.path(field).set(nullableLeadText); }
  for (const field of ["fromDate", "toDate", "lastContactedDate", "nextFollowupDate"]) schema.path(field).default(null);
  for (const field of choiceFields) {
    if (!["source", "status", "priority"].includes(field)) schema.path(field).default(null);
    schema.path(field).set(value => normalizeLeadChoice(field, value));
  }
  schema.path("mobileNumber").set(normalizeLeadPhone);
  schema.path("mobileNumber").validate(value => typeof value === "string" && /^\+?[1-9]\d{6,14}$/.test(value), "Enter a valid phone number.");
  schema.path("leadTime").default(() => indiaLeadTime());
  schema.path("leadTime").validate(value => value == null || /^([01]\d|2[0-3]):[0-5]\d$/.test(value), "Use a valid HH:mm time in Asia/Kolkata.");
  for (const [field, choices] of Object.entries({ objections: LEAD_OBJECTIONS, nextActionItem: LEAD_NEXT_ACTIONS, reasonNotClosedToday: LEAD_NOT_CLOSING_REASONS })) schema.path(field).enum(...choices, null);
  schema.path("vehicleType").set(value => value === "unknown" || value === "" ? null : value);
  for (const field of ["leadOwner", "strategyPreparedBy"]) schema.path(field).validate({
    validator: async function (value) {
      if (value == null) return true;
      const query = this instanceof mongoose.Query;
      if (!query && !this.isNew && !this.isModified(field)) return true;
      const session = query ? this.getOptions().session : this.$session();
      return inTurn(session, async () => {
      let company = this.company;
      if (query && !this.getUpdate()?.$set?.company && !this.getUpdate()?.company) {
        // The lead, its business and the executive in one read: this runs inside
        // the transaction, where every extra read is another wait.
        const person = (localField, filter) => ({ $lookup: { from: User.collection.name, localField, foreignField: "_id", as: localField, pipeline: [{ $match: filter }, { $project: { businessName: 1 } }] } });
        const [found] = await this.model.aggregate([{ $match: this.model.find(this.getFilter()).cast(this.model) }, { $limit: 1 },
          { $project: { current: `$${field}`, company: 1, next: { $literal: value } } }, person("company", {}),
          person("next", { role: LEAD_SALES_ROLE, accountStatus: "ACTIVE", deletedAt: null })]).session(session || null);
        if (!found) return false;
        if (String(found.current || "") === String(value)) return true;
        return Boolean(found.company[0] && found.next[0] && found.company[0].businessName === found.next[0].businessName);
      }
      if (query) {
        const current = await this.model.findOne(this.getFilter()).select(`${field} company`).session(session || null).lean();
        if (current && String(current[field] || "") === String(value)) return true;
        company = this.getUpdate()?.$set?.company || this.getUpdate()?.company || current?.company;
      }
      if (!company) return false;
      const employer = await User.findById(company).select("businessName").session(session || null).lean();
      if (!employer) return false;
      return Boolean(await User.exists({ _id: value, businessName: employer.businessName, role: LEAD_SALES_ROLE,
        accountStatus: "ACTIVE", deletedAt: null }).session(session || null));
      });
    }, message: `${field} must reference an active Sales Executive in the lead's business.`,
  });
  schema.pre("validate", function () {
    if (this.isModified("residents")) this.residency = this.residents?.toLowerCase() || null;
    else if (this.isModified("residency")) this.residents = normalizeLeadChoice("residents", this.residency);
    if (this.isModified("whatsapp")) this.whatsappSent = this.whatsapp === "Yes" ? true : this.whatsapp === "No" ? false : null;
    else if (this.isModified("whatsappSent") && typeof this.whatsappSent === "boolean") this.whatsapp = this.whatsappSent ? "Yes" : "No";
    try { this.totalDays = leadCalendarDays(this.fromDate, this.toDate); }
    catch (error) { this.invalidate("toDate", error.message); }
    if (!this.isModified("lastActivityAt")) this.lastActivityAt = new Date();
  });
  // Direct ODM updates must obey the same server-side date calculation as saves.
  schema.pre(["findOneAndUpdate", "updateOne", "updateMany"], async function () {
    const update = this.getUpdate();
    if (!update || Array.isArray(update)) throw new Error("Lead writes must use validated document updates.");
    const set = update.$set || (Object.keys(update).some(key => key.startsWith("$")) ? {} : { ...update });
    const unset = update.$unset || {};
    const touched = ["fromDate", "toDate", "totalDays"].some(key => key in set || key in unset);
    if (touched) {
      let current = null;
      if (!["fromDate", "toDate"].every(key => key in set || key in unset)) {
        if (this.op === "updateMany") throw new Error("Updating rental dates for multiple leads requires both date boundaries.");
        current = await this.model.findOne(this.getFilter()).select("fromDate toDate").session(this.getOptions().session || null).lean();
        if (current) {
          const filter = this.getFilter();
          this.setQuery({ ...filter, $and: [...(filter.$and || []),
            { fromDate: { $eq: current.fromDate ?? null } }, { toDate: { $eq: current.toDate ?? null } }] });
        }
      }
      const from = "fromDate" in unset ? null : "fromDate" in set ? set.fromDate : current?.fromDate;
      const to = "toDate" in unset ? null : "toDate" in set ? set.toDate : current?.toDate;
      try { set.totalDays = leadCalendarDays(from, to); }
      catch (error) { const validation = new mongoose.Error.ValidationError(); validation.addError("toDate", new mongoose.Error.ValidatorError({ path: "toDate", message: error.message })); throw validation; }
    }
    if (!Object.hasOwn(set, "lastActivityAt")) set.lastActivityAt = new Date();
    const increment = { ...update.$inc, __v: update.$inc?.__v ?? 1 };
    if (!update.$set && !Object.keys(update).some(key => key.startsWith("$"))) this.setUpdate({ $set: set, $inc: increment });
    else this.setUpdate({ ...update, $set: set, $inc: increment });
    this.setOptions({ runValidators: true });
  });
}
