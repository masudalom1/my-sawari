import asyncHandler from "../utils/asyncHandler.js";
import { hrActor, hrConfiguration } from "../services/hrAccess.service.js";
// Request metadata after existing authentication/RBAC; this performs no
// assignment or ownership check and never accepts an identity from the client.
export default asyncHandler(async (req, res, next) => {
  req.hrActor = hrActor(req.user);
  req.hrConfiguration = await hrConfiguration();
  res.set("Cache-Control", "private, no-store"); next();
});
