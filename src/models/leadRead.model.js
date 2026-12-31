import mongoose from "mongoose";

// What each user has read. "<user>" holds the time up to which everything is read;
// "<user>:<lead>" the time that lead was last opened. Only the _id index is needed.
const schema = new mongoose.Schema({
  _id: String,
  at: { type: Date, required: true },
  // Conversations only ("<user>:<conversation>"): put back to unread by hand.
  markedUnread: Boolean,
}, { collection: "vercelLeadReads", versionKey: false });

export default mongoose.model("LeadRead", schema);
