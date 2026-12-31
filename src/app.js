// Import-time service configuration must see the same environment as server.js,
// including DOTENV_CONFIG_PATH and host-provided production overrides.
import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import compression from "compression";
import cookieParser from "cookie-parser";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import hpp from "hpp";
import path from "path";
import ApiError from "./utils/ApiError.js";
import { isLeadWebhookRequest } from "./integrations/config.js";
import {
  isMembershipRequest,
  isLeadManagementRequest,
  isLeadConversationRequest,
  safeRequestLogPath,
  trustedBrowserOrigin,
} from "./utils/requestLogging.js";

import authRoutes from "./routes/auth.routes.js";
import notFound from "./middlewares/notFound.middleware.js";
import serverTiming from "./middlewares/serverTiming.middleware.js";
import availabilityMiddleware from "./middlewares/availability.middleware.js";
import errorHandler from "./middlewares/error.middleware.js";
import handoverRoutes from "./routes/handover.routes.js";
import vehicleRoutes from "./routes/vehicle.routes.js";
import vehicleOwnerRoutes from "./routes/vehicleOwner.routes.js";
import vehicleReturnRoutes from "./routes/vehicleReturn.routes.js";
import customerRoutes from "./routes/customer.routes.js";
import leadRoutes from "./routes/lead.routes.js";
import leadIntegrationRoutes from "./routes/leadIntegration.routes.js";
import bookingRoutes from "./routes/bookingRoutes.js";
import dashboardRoutes from "./routes/dashboard.routes.js";
import membershipRoutes from "./routes/membership.routes.js";
import expenseRoutes from "./routes/expense.routes.js";
import { trackWriteRequests } from "./realtime/changeFeed.js";
import PaymentsHistory from "./routes/paymentHistory.js";
import refundRequestRoutes from "./routes/refundRequest.routes.js";
import extendBookingRoutes from "./routes/extendBooking.routes.js";
import serviceTaskRoutes from "./routes/serviceTask.routes.js";
import qrRoutes from "../src/routes/qrRoutes.js";
import apiActivityLogRoutes from "./routes/apiActivityLog.routes.js";
import hrRoutes from "./routes/hr.routes.js";
import employeeRoutes from "./routes/employee.routes.js";
import attendanceRoutes from "./routes/attendance.routes.js";
import payrollSettingsRoutes from "./routes/payrollSettings.routes.js";
import advanceRoutes from "./routes/advance.routes.js";
import adjustmentRoutes from "./routes/adjustment.routes.js";
import payrollRoutes from "./routes/payroll.routes.js";

const app = express();

// trust proxy (important for production)
app.set("trust proxy", 1);

// cors
app.use(
  cors({
    origin: (origin, callback) =>
      callback(
        trustedBrowserOrigin(origin)
          ? null
          : new ApiError(403, "Browser origin is not allowed."),
        true,
      ),
    credentials: true,
    // Lets the dashboard honour the server's own rate-limit wait.
    exposedHeaders: ["Retry-After"],
    // Cache only the existing allowlisted preflight policy; authorization and
    // token verification still run independently on every actual API request.
    // Browsers cache a preflight per exact URL; 2 h is Chrome's maximum, so a
    // page revisited after 10+ minutes no longer pays an extra round trip
    // (~0.3 s from India) before each API call.
    maxAge: 7200,
  }),
);

// Opt-in Server-Timing diagnostics (PERF_SERVER_TIMING=on); no-op otherwise
app.use(serverTiming);

// security headers
app.use(helmet());

// Health probes (/health/live, /health/ready) and graceful shutdown drain guard
// must bypass logging, body parsing, rate limits, and auth while keeping CORS/Helmet.
app.use(availabilityMiddleware);

// logging
morgan.token("privacy-url", safeRequestLogPath);
app.use(
  morgan(
    ":method :privacy-url :status :response-time ms - :res[content-length]",
  ),
);

// compression
app.use(compression());

// cookies
app.use(cookieParser());

// body parser
// 🔧 CHANGED: QR card templates carry uploaded images (up to ~6 MB), so their
// routes skip this 10kb parser and use their own 8mb parser inside qrRoutes.js
// (const templateJson = express.json({ limit: "8mb" })).
// Lead Management permits bounded form notes (64kb), and handovers permit
// image URL lists (100kb). Other routes keep the strict 10kb limit.

// True for /api/v1/qr/templates, /api/v1/qr/templates/:id, /api/v1/qr/templates/:id/default.
// Uses originalUrl + a regex so it still matches with a double slash or query string.
const isQrTemplateRoute = (req) =>
  /\/qr\/templates(\/|\?|$)/.test(req.originalUrl || req.url || "");
const isHandoverPayloadRoute = (req) =>
  /\/(?:handover\/(?:save-images|create|draft)|vehicle-return\/receive)(?:\/|\?|$)/.test(
    req.originalUrl || req.url || "",
  );

const jsonParser = express.json({
  limit: "10kb",
});

const handoverJsonParser = express.json({
  limit: "100kb",
});
// All validated conversation/strategy fields can legitimately exceed 10 KB
// together. Keep the larger JSON allowance scoped to Lead Management only.
const leadManagementJsonParser = express.json({ limit: "64kb" });

const urlencodedParser = express.urlencoded({
  extended: true,
  limit: "10kb",
});

// JSON bodies: 10kb everywhere, except QR template routes (parsed later in qrRoutes.js)
// Lead Management forms (64kb), and handover payloads (100kb for URL lists).
app.use((req, res, next) =>
  isQrTemplateRoute(req) || isLeadWebhookRequest(req)
    ? next()
    : isLeadManagementRequest(req)
      ? leadManagementJsonParser(req, res, next)
      : isHandoverPayloadRoute(req)
      ? handoverJsonParser(req, res, next)
      : jsonParser(req, res, next),
);

// Form bodies: same rule
app.use((req, res, next) =>
  isQrTemplateRoute(req) || isLeadWebhookRequest(req) ? next() : urlencodedParser(req, res, next),
);

// prevent HTTP param pollution
app.use(hpp());

// 🔧 CHANGED: removed duplicate express.static lines, kept only one
app.use("/uploads", express.static(path.join(process.cwd(), "uploads")));

// ==========================================================
// 🔧 CHANGED: Rate limiting — split into general + upload-specific
// Previously ONE global limiter (max 200 / 15min) sat in front
// of EVERY route, including the 9-images-per-handover upload flow.
// If 2-3 users shared a public IP (same WiFi/office/carrier NAT),
// they were also sharing that single 200-request bucket, causing
// uploads to silently fail as "network errors" once it filled up.
// ==========================================================

// General limiter for auth, listing, etc. — generous ceiling
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 500, // 🔧 CHANGED: raised from 200
  standardHeaders: true,
  legacyHeaders: false,
  // 🔧 CHANGED: key by logged-in user if available, else fall back to IP
  // (ipKeyGenerator groups IPv6 addresses by subnet, as express-rate-limit v8 requires)
  keyGenerator: (req) => req.user?._id?.toString() || ipKeyGenerator(req.ip),
  message: {
    success: false,
    message: "Too many requests, please try again later.",
  },
});

// Dedicated, more generous limiter for image upload routes
const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300, // room for 9 images x multiple handovers x retries
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?._id?.toString() || ipKeyGenerator(req.ip),
  message: {
    success: false,
    message: "Too many uploads, please slow down and try again shortly.",
  },
});

// Dedicated, more generous limiter for permission checks so shared office IPs never lock out UI tabs
const permissionsLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 3000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?._id?.toString() || ipKeyGenerator(req.ip),
  message: {
    success: false,
    message: "Too many permission checks, please try again shortly.",
  },
});

// An open inbox reads each message as it arrives. Its routes also limit each
// signed-in user, so colleagues behind one office IP do not block each other.
const conversationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 6000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip),
  message: { success: false, message: "Too many requests, please try again shortly." },
});

// Apply upload limiter ONLY to the image upload route
app.use("/api/v1/handover/image", uploadLimiter);
app.use("/api/v1/auth/permissions/me", permissionsLimiter);
app.use("/api/v1/leads/manage/conversations", conversationLimiter);

// Apply general limiter to everything else
app.use((req, res, next) => {
  if (
    isLeadWebhookRequest(req) || isLeadConversationRequest(req) || req.path.startsWith("/api/v1/handover/image") ||
    req.path === "/api/v1/auth/permissions/me"
  ) {
    return next(); // handled by dedicated limiter above
  }
  generalLimiter(req, res, next);
});

app.use((req, res, next) => {
  console.log("REQUEST:", req.method, safeRequestLogPath(req));
  next();
});
// Never put request body values or keys into logs: they can contain customer,
// payment or authentication data even on otherwise unrelated routes.
// Membership checks are a mobile-number lookup: the body is only the number.
const isMembershipLookup = isMembershipRequest;

app.use((req, res, next) => {
  if (process.env.NODE_ENV !== "production" && !isMembershipLookup(req)) {
    console.log("BODY:", "[REDACTED]");
  }
  next();
});

// Read-only lookup sent as POST (keeps the mobile number out of URL logs).
// Mounted before write tracking so a check never invalidates caches or
// pushes dashboard refreshes. The Memberships page's sell and revoke routes
// add trackWriteRequests themselves.
app.use("/api/v1/memberships", membershipRoutes);
app.use("/api/v1/expenses", expenseRoutes);
// Shared HR uses existing authentication/RBAC and private configuration reads.
app.use("/api/v1/hr", hrRoutes);
// Employee commands retain version fencing, audit receipts and financial
// transactions. Shared HR sends data-free invalidations after successful writes.
app.use("/api/v1/employees", employeeRoutes);
app.use("/api/v1/attendance", attendanceRoutes);
app.use("/api/v1/payroll-settings", payrollSettingsRoutes);
app.use("/api/v1/advances", advanceRoutes);
app.use("/api/v1/employee-adjustments", adjustmentRoutes);
app.use("/api/v1/payroll", payrollRoutes);

// Provider URLs may contain receiver credentials. Mount before generic write
// diagnostics; the receiver emits data-free invalidations after actual writes.
app.use("/api/v1/leads/integrations", leadIntegrationRoutes);

// Real-time dashboard updates + cache invalidation on writes
app.use(trackWriteRequests);

// routes
app.get("/test", (req, res) => {
  res.send("This is a Test Route!");
});
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/handover", handoverRoutes);
app.use("/api/v1/vehicles", vehicleRoutes);
app.use("/api/v1/vehicle-owners", vehicleOwnerRoutes);
app.use("/api/v1/vehicle-return", vehicleReturnRoutes);
app.use("/api/v1/customers", customerRoutes);
app.use("/api/v1/leads", leadRoutes);
app.use("/api/v1/bookings", bookingRoutes);
app.use("/api/v1/dashboard", dashboardRoutes);
app.use("/api/v1/dashboard/payments-history", PaymentsHistory);
app.use("/api/v1/refund-requests", refundRequestRoutes);
app.use("/api/v1/extend-booking", extendBookingRoutes);
app.use("/api/v1/service", serviceTaskRoutes);
app.use("/api/v1/qr", qrRoutes);
app.use("/api/v1/activity-logs", apiActivityLogRoutes);
// 404
app.use(notFound);

// global error handler
app.use(errorHandler);

export default app;
