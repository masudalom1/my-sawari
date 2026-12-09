import express from "express";
import authMiddleware from "../middlewares/auth.middleware.js";
import restrictTo from "../middlewares/restrictTo.middleware.js";
import { getApiActivityLogs, getApiActivityLogChanges } from "../controllers/apiActivityLog.controller.js";

const router = express.Router();

router.get("/", authMiddleware, restrictTo("SUPER_ADMIN"), getApiActivityLogs);
router.get("/:id/changes", authMiddleware, restrictTo("SUPER_ADMIN"), getApiActivityLogChanges);

export default router;
