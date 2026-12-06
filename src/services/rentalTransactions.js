import mongoose from "mongoose";
import ApiError from "../utils/ApiError.js";

// Probe the actual connection without creating a collection or writing a record.
// A URI or a replica-set name alone does not prove transactions are usable.
export async function rentalTransactionCapability(connection = mongoose.connection, collectionName = "handovers") {
  const unavailable = { available: false, reason: "Rental saving is disabled until database transaction support can be verified." };
  if (connection.readyState !== 1) return unavailable;
  let session;
  try {
    const hello = await connection.db.admin().command({ hello: 1, maxTimeMS: 3000 });
    if (!(hello.setName || hello.msg === "isdbgrid") || hello.logicalSessionTimeoutMinutes == null || hello.maxWireVersion < 8) {
      return { ...unavailable, reason: "Rental saving requires MongoDB with usable replica-set or sharded-cluster transactions." };
    }
    session = await connection.startSession();
    session.startTransaction({ readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" });
    await connection.db.collection(collectionName).findOne({ _id: null }, { session, projection: { _id: 1 }, maxTimeMS: 3000 });
    await session.abortTransaction();
    return { available: true, reason: null };
  } catch {
    return unavailable;
  } finally {
    if (session?.inTransaction()) await session.abortTransaction().catch(() => {});
    await session?.endSession().catch(() => {});
  }
}

export async function assertRentalTransactions() {
  const capability = await rentalTransactionCapability();
  if (!capability.available) throw new ApiError(503, capability.reason);
}
