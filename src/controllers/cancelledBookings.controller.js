import { readCancelledBookings } from "../services/cancelledBookings.js";

export async function getCancelledBookings(req, res, next) {
  try { res.json(await readCancelledBookings(req.user, req.query)); }
  catch (error) { next(error); }
}
