import { calculateTripToll } from "../services/tollguru.service.js";

/**
 * POST /api/v1/toll/calculate
 * Calculates round-trip FASTag toll charges between origin and destination.
 */
export const calculateToll = async (req, res, next) => {
  try {
    const { destination, origin, destinationCoords, originCoords, vehicleType } =
      req.body || {};

    if (!destination || typeof destination !== "string" || !destination.trim()) {
      return res.status(400).json({
        success: false,
        message: "Destination is required to calculate toll.",
      });
    }

    const result = await calculateTripToll({
      destination: destination.trim(),
      origin: origin ? origin.trim() : undefined,
      destinationCoords,
      originCoords,
      vehicleType,
    });

    return res.status(200).json(result);
  } catch (error) {
    next(error);
  }
};
