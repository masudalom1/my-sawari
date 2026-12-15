import asyncHandler from "../utils/asyncHandler.js";
import ApiError from "../utils/ApiError.js";
import { readAbort } from "../utils/readAbort.js";
import { createReadLimiter } from "../realtime/readLimiter.js";
import { prepareRevenueReport, loadRevenueReport } from "../services/revenueReport.service.js";

const sourceReads = createReadLimiter({ maxConcurrent: 4, maxQueued: 16 });
export const revenueReportContext = asyncHandler(async (req, _res, next) => {
  req.revenueReport = await prepareRevenueReport(req.query, req.user);
  next();
});
export const getRevenueReport = asyncHandler(async (req, res) => {
  const read = readAbort(res);
  try {
    const report = await sourceReads.run(() => loadRevenueReport(req.revenueReport, read.signal), { signal: read.signal });
    if (!read.signal.aborted) res.status(200).json(report);
  } catch (error) {
    if (read.signal.aborted) return;
    if (error.code === 50) throw new ApiError(503, "Revenue reporting timed out. Narrow the range and retry.");
    throw error;
  } finally { read.release(); }
});
