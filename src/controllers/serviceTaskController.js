import asyncHandler from "../utils/asyncHandler.js";
import { listServiceTasks, serviceTaskDetails, serviceTasksForBookings, serviceTeamMembers, changeServiceTask } from "../services/serviceTasks.js";
import { sendDriverAssignedMessage } from "../services/wati.service.js";
import { markChanged } from "../realtime/changeFeed.js";

export const getServiceTasks = asyncHandler(async (req, res) => res.json(await listServiceTasks(req)));
export const getServiceTaskById = asyncHandler(async (req, res) => res.json(await serviceTaskDetails(req)));
export const getTasksForBookings = asyncHandler(async (req, res) => res.json(await serviceTasksForBookings(req)));
export const getTeamMembers = asyncHandler(async (req, res) => res.json(await serviceTeamMembers(req)));
const change = operation => asyncHandler(async (req, res) => {
  const result = await changeServiceTask(req, operation);
  // Only invalidation topics cross company rooms; readers always reauthorize.
  markChanged(["serviceTasks"]);
  if (result.notify) {
    const notification = await sendDriverAssignedMessage(result.response.data);
    result.response.notification = { sent: notification.success, message: notification.success ? "Assignment notification sent." : "Task assigned; WhatsApp notification could not be sent. Contact the team member directly." };
  }
  res.json(result.response);
});
export const assignServiceTask = change("assign");
export const startServiceTask = change("start");
export const reachServiceTask = change("reach");
export const completeServiceTask = change("complete");
