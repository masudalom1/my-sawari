import { isDeepStrictEqual } from "node:util";
import mongoose from "mongoose";
import { CONVERSATION_INDEXES } from "./conversation-indexes.js";

// Unique indexes are what stop duplicates, and a collection cannot be created
// inside a snapshot transaction. Nothing is stored until the migration has run.
const verified = new WeakMap();
const CACHE_MS = 5000;

// MongoDB rewrites text keys as _fts/_ftsx. Validate the actual text fields,
// weights and language settings as well as the compound prefix.
export function conversationIndexMatches(actual, expected) {
  const { key, name, unique, partialFilterExpression } = expected;
  if (actual.name !== name || (actual.unique === true) !== (unique === true) ||
      !isDeepStrictEqual(actual.partialFilterExpression, partialFilterExpression)) return false;
  for (const option of ["sparse", "expireAfterSeconds", "collation"]) {
    if (!isDeepStrictEqual(actual[option], expected[option])) return false;
  }
  if (actual.hidden === true) return false;
  const textFields = Object.entries(key).filter(([, type]) => type === "text");
  if (!textFields.length) return isDeepStrictEqual(actual.key, key);
  const storedKey = {};
  for (const [field, type] of Object.entries(key)) {
    if (type === "text") { storedKey._fts = "text"; storedKey._ftsx = 1; }
    else storedKey[field] = type;
  }
  return isDeepStrictEqual(actual.key, storedKey) &&
    isDeepStrictEqual(actual.weights, expected.weights || Object.fromEntries(textFields.map(([field]) => [field, 1]))) &&
    actual.default_language === (expected.default_language || "english") &&
    actual.language_override === (expected.language_override || "language");
}

// Read-only and shared by the API, migration and operator check command.
// Never include a URI or customer records in this report.
export async function inspectConversationStore(db) {
  if (!db) return { ready: false, collections: [], reason: "database_unavailable" };
  const collections = [];
  for (const [name, expected] of Object.entries(CONVERSATION_INDEXES)) {
    let actual = [], exists = true;
    try { actual = await db.collection(name).indexes(); }
    catch (error) { if (error.code !== 26) throw error; exists = false; }
    collections.push({ name, exists, indexes: expected.map(index => {
      const stored = actual.find(item => item.name === index.name);
      return { name: index.name, state: !stored ? "missing" : conversationIndexMatches(stored, index) ? "ready" : "mismatched" };
    }) });
  }
  return { ready: collections.every(item => item.exists && item.indexes.every(index => index.state === "ready")), collections };
}

export async function conversationStoreReady() {
  const { db, readyState } = mongoose.connection;
  if (readyState !== 1 || !db) return false;
  if (Date.now() - (verified.get(db) || 0) < CACHE_MS) return true;
  const report = await inspectConversationStore(db);
  if (report.ready) verified.set(db, Date.now());
  else verified.delete(db); // A failed check must recover immediately after migration.
  return report.ready;
}
mongoose.connection.on("disconnected", () => { if (mongoose.connection.db) verified.delete(mongoose.connection.db); });
