import { isDeepStrictEqual } from "node:util";
import mongoose from "mongoose";
import { CONVERSATION_INDEXES } from "./conversation-indexes.js";

// Unique indexes are what stop duplicates, and a collection cannot be created
// inside a snapshot transaction. Nothing is stored until the migration has run.
let verified = false;
export async function conversationStoreReady() {
  if (verified) return true;
  for (const [name, expected] of Object.entries(CONVERSATION_INDEXES)) {
    let actual;
    try { actual = await mongoose.connection.db.collection(name).indexes(); }
    catch (error) { if (error.code === 26) return false; throw error; }
    if (!expected.every(({ key, name: index, unique, partialFilterExpression: partial }) => actual.some(item => item.name === index && (item.unique === true) === (unique === true) &&
      isDeepStrictEqual(item.partialFilterExpression, partial) && (Object.values(key).includes("text") || isDeepStrictEqual(item.key, key))))) return false;
  }
  return verified = true;
}
