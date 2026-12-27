import mongoose from "mongoose";
import multer from "multer";
import ApiError from "../utils/ApiError.js";
import { hrErrorDiagnostic } from "../utils/hrDiagnostics.js";
import { employeeSchemaErrorBody } from "../utils/employeeValidation.js";
import { isMembershipRequest, isLeadManagementRequest, isExpenseRequest, isHrRequest, isReturnTrackingRequest, isHandoverTrackingRequest, safeRequestLogPath } from "../utils/requestLogging.js";

// Status for errors that don't carry one themselves.
const resolveStatusCode = (err, res, leadRead = false) => {
  // Fleet reads validate route/query input before querying. ODM errors here
  // describe stored data or server failures, not an invalid customer request.
  if (leadRead && err instanceof mongoose.Error) return 500;
  // ApiError sets statusCode; body-parser / http-errors set status.
  const explicit = Number(err.statusCode || err.status);
  if (explicit >= 400 && explicit < 600) return explicit;

  // Invalid ObjectId / value in a query, failed schema validation, bad upload.
  if (
    err instanceof mongoose.Error.CastError ||
    err instanceof mongoose.Error.ValidationError ||
    err instanceof mongoose.Error.StrictModeError ||
    err instanceof multer.MulterError
  ) {
    return 400;
  }

  // A status set before next(err), e.g. notFound's 404.
  return res.statusCode >= 400 ? res.statusCode : 500;
};

const errorHandler = (err, req, res, next) => {
  const leadRequest = isLeadManagementRequest(req);
  const statusCode = resolveStatusCode(err, res, leadRequest && req.method === "GET");
  const isProduction = process.env.NODE_ENV === "production";
  const membershipRequest = isMembershipRequest(req);
  if (leadRequest) res.set("Cache-Control", "no-store");
  const expenseRequest = isExpenseRequest(req);
  const trackingRequest = isReturnTrackingRequest(req) || isHandoverTrackingRequest(req);
  const hrRequest = isHrRequest(req);
  const diagnostic = hrRequest && statusCode >= 500 ? hrErrorDiagnostic(req, err, statusCode) : null;
  if (diagnostic) res.set("X-HR-Diagnostic-Id", diagnostic.diagnosticId);

  if (statusCode >= 500) {
    // Driver messages/stacks can include query values and connection URIs.
    console.error(`${req.method} ${safeRequestLogPath(req)} failed`, diagnostic || { statusCode });
  }

  // Client errors that define their whole response (e.g. availability
  // conflicts with a `code` and conflict details).
  if (statusCode < 500 && err.responseBody && typeof err.responseBody === "object") {
    return res.status(statusCode).json(err.responseBody);
  }

  if (statusCode === 400 && /^\/api\/v1\/employees(?:\/|$)/i.test(req.originalUrl || req.url || "") &&
      (err instanceof mongoose.Error.ValidationError || err instanceof mongoose.Error.CastError || err instanceof mongoose.Error.StrictModeError)) {
    return res.status(400).json(employeeSchemaErrorBody(err));
  }

  res.status(statusCode).json({
    success: false,
    ...(diagnostic && { diagnosticId: diagnostic.diagnosticId }),
    ...(!membershipRequest && !leadRequest && !expenseRequest && !trackingRequest && !hrRequest && err.balance && { balance: err.balance }),
    // Server-side failures can carry driver/internal details; keep those out of production responses.
    message:
      (statusCode >= 500 && (isProduction || membershipRequest || leadRequest || expenseRequest || trackingRequest || hrRequest))
        ? "Internal Server Error"
        : leadRequest && !(err instanceof ApiError) ? statusCode === 413 ? "Lead request is too large." : "Invalid lead request."
        : hrRequest && !(err instanceof ApiError) ? "Invalid HR request."
        : trackingRequest && !(err instanceof ApiError) ? isHandoverTrackingRequest(req) ? "Invalid handover request." : "Invalid vehicle return request."
        : expenseRequest && !(err instanceof ApiError) ? "Invalid expense request."
        : membershipRequest && !(err instanceof ApiError) ? "Invalid membership request."
        : err.message || "Internal Server Error",
    stack: isProduction || membershipRequest || leadRequest || expenseRequest || trackingRequest || hrRequest ? null : err.stack,
  });
};

export default errorHandler;
