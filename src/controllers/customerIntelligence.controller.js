import asyncHandler from "../utils/asyncHandler.js";
import {
  createAbTestForCompany,
  getGlobalActivityExplorer,
  getIntelligenceDirectory,
  getIntelligenceSuite,
  getSingleAppUserIntelligence,
  launchBehavioralCampaign,
  listAbTestsForCompany,
  updateAbTestForCompany,
} from "../services/customerIntelligence.service.js";

export const getCustomerIntelligenceSuite = asyncHandler(async (req, res) => {
  const data = await getIntelligenceSuite(req.user, req.query);
  res.status(200).json({ success: true, data });
});

export const getCustomerIntelligenceDirectory = asyncHandler(async (req, res) => {
  const data = await getIntelligenceDirectory(req.user, req.query);
  res.status(200).json({ success: true, data });
});

export const getCustomerGlobalActivity = asyncHandler(async (req, res) => {
  const data = await getGlobalActivityExplorer(req.user, req.query);
  res.status(200).json({ success: true, data });
});

export const getCustomerSingleIntelligence = asyncHandler(async (req, res) => {
  const data = await getSingleAppUserIntelligence(req.user, req.params.id);
  res.status(200).json({ success: true, data });
});

export const triggerIntelligenceCampaign = asyncHandler(async (req, res) => {
  const data = await launchBehavioralCampaign(req.user, req.body);
  res.status(201).json({
    success: true,
    message:
      data.deliveryStatus === "dispatched"
        ? `Campaign pushed to ${data.dispatchedCount} customer(s).`
        : "Campaign logged in Customer Intelligence.",
    data,
  });
});

export const getAbTests = asyncHandler(async (req, res) => {
  const data = await listAbTestsForCompany(req.user);
  res.status(200).json({ success: true, data });
});

export const createAbTest = asyncHandler(async (req, res) => {
  const data = await createAbTestForCompany(req.user, req.body);
  res.status(201).json({ success: true, data });
});

export const updateAbTest = asyncHandler(async (req, res) => {
  const data = await updateAbTestForCompany(req.user, req.params.id, req.body);
  res.status(200).json({ success: true, data });
});
