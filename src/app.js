import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import compression from "compression";
import cookieParser from "cookie-parser";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import hpp from "hpp";
import path from "path";

import authRoutes from "./routes/auth.routes.js";
import notFound from "./middlewares/notFound.middleware.js";
import errorHandler from "./middlewares/error.middleware.js";
import handoverRoutes from "./routes/handover.routes.js";
import vehicleRoutes from "./routes/vehicle.routes.js";
import vehicleReturnRoutes from "./routes/vehicleReturn.routes.js";
import customerRoutes from "./routes/customer.routes.js";
import leadRoutes from "./routes/lead.routes.js";
import bookingRoutes from "./routes/bookingRoutes.js";
import dashboardRoutes from "./routes/dashboard.routes.js";
import membershipRoutes from "./routes/membership.routes.js";
import { trackWriteRequests } from "./realtime/changeFeed.js";
import PaymentsHistory from "./routes/paymentHistory.js"
import refundRequestRoutes from "./routes/refundRequest.routes.js";
import qrRoutes from "../src/routes/qrRoutes.js"
import apiActivityLogRoutes from "./routes/apiActivityLog.routes.js";

dotenv.config();

const app = express();

// trust proxy (important for production)
app.set("trust proxy", 1);

// cors
app.use(
  cors({
    origin: true,
    credentials: true,
  }),
);

// security headers
app.use(helmet());

// logging
app.use(morgan("dev"));

// compression
app.use(compression());

// cookies
app.use(cookieParser());

// body parser
// 🔧 CHANGED: QR card templates carry uploaded images (up to ~6 MB), so their
// routes skip this 10kb parser and use their own 8mb parser inside qrRoutes.js
// (const templateJson = express.json({ limit: "8mb" })).
// Every other route keeps the strict 10kb limit.

// True for /api/v1/qr/templates, /api/v1/qr/templates/:id, /api/v1/qr/templates/:id/default.
// Uses originalUrl + a regex so it still matches with a double slash or query string.
const isQrTemplateRoute = (req) => /\/qr\/templates(\/|\?|$)/.test(req.originalUrl || req.url || "");

const jsonParser = express.json({
  limit: "10kb",
});

const urlencodedParser = express.urlencoded({
  extended: true,
  limit: "10kb",
});

// JSON bodies: 10kb everywhere, except QR template routes (parsed later in qrRoutes.js)
app.use((req, res, next) => (isQrTemplateRoute(req) ? next() : jsonParser(req, res, next)));

// Form bodies: same rule
app.use((req, res, next) => (isQrTemplateRoute(req) ? next() : urlencodedParser(req, res, next)));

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

// Apply upload limiter ONLY to the image upload route
app.use("/api/v1/handover/image", uploadLimiter);

// Apply general limiter to everything else
app.use((req, res, next) => {
  if (req.path.startsWith("/api/v1/handover/image")) {
    return next(); // already handled above, skip general limiter
  }
  generalLimiter(req, res, next);
});

app.use((req, res, next) => {
  console.log("REQUEST:", req.method, req.originalUrl);
  next();
});
// Request bodies carry passwords, tokens and customer ID numbers: never log
// them in production, and mask those fields everywhere else.
const SENSITIVE_BODY_KEYS = new Set([
  "mobileNumber",
  "alternateMobileNumber",
  "password",
  "confirmPassword",
  "refreshToken",
  "accessToken",
  "token",
  "aadhaarNumber",
  "drivingLicenseNumber",
  "upiLast4",
]);

const redactBody = (value) => {
  if (Array.isArray(value)) return value.map(redactBody);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [
      key,
      SENSITIVE_BODY_KEYS.has(key) ? "[REDACTED]" : redactBody(v),
    ]),
  );
};

// Membership checks are a mobile-number lookup: the body is only the number.
const isMembershipLookup = (req) => req.path.startsWith("/api/v1/memberships");

app.use((req, res, next) => {
  if (process.env.NODE_ENV !== "production" && !isMembershipLookup(req)) {
    console.log("BODY:", redactBody(req.body));
  }
  next();
});

// Read-only lookup sent as POST (keeps the mobile number out of URL logs).
// Mounted before write tracking so a check never invalidates caches or
// pushes dashboard refreshes. The Memberships page's sell and revoke routes
// add trackWriteRequests themselves.
app.use("/api/v1/memberships", membershipRoutes);

// Real-time dashboard updates + cache invalidation on writes
app.use(trackWriteRequests);

// routes
app.get("/test", (req, res) => {
  res.send("This is a Test Route!");
});
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/handover", handoverRoutes);
app.use("/api/v1/vehicles", vehicleRoutes);
app.use("/api/v1/vehicle-return", vehicleReturnRoutes);
app.use("/api/v1/customers", customerRoutes);
app.use("/api/v1/leads", leadRoutes);
app.use("/api/v1/bookings", bookingRoutes);
app.use("/api/v1/dashboard", dashboardRoutes);
app.use("/api/v1/dashboard/payments-history", PaymentsHistory);
app.use("/api/v1/refund-requests", refundRequestRoutes);
app.use("/api/v1/qr", qrRoutes);
app.use("/api/v1/activity-logs", apiActivityLogRoutes);
// 404
app.use(notFound);

// global error handler
app.use(errorHandler);

export default app;