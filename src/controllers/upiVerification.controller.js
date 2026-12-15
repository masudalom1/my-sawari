import { readUpiView, verifyUpi } from "../services/upiVerification.service.js";
import { readAbort } from "../utils/readAbort.js";

export const getUpiVerification = async (req, res, next) => {
  const read = readAbort(res);
  try { res.set("Cache-Control", "private, no-store"); return res.json(await readUpiView(req.user, req.query, { signal: read.signal })); }
  catch (error) { if (!read.signal.aborted) next(error); }
  finally { read.release(); }
};
export const verifyUpiPayment = async (req, res, next) => {
  try { res.set("Cache-Control", "private, no-store"); return res.json(await verifyUpi(req.user, req.params.id, req.body)); }
  catch (error) { next(error); }
};
