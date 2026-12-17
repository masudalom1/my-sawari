import mongoose from "mongoose";

// Strict schemas reject new ownership fields. Hydrated historical fields remain
// untouched in MongoDB: writes use validated saves, never document replacement.
export const userField = (required = true) => ({ type: mongoose.Schema.Types.ObjectId, ref: "User", required });
export const hrModelOptions = collection => ({ collection, timestamps: true, autoCreate: false, autoIndex: false, strict: "throw" });

export function appendOnly(schema, label) {
  schema.pre("save", function () { if (!this.isNew) throw new Error(`${label} is append-only`); });
  for (const method of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace", "deleteOne", "deleteMany", "findOneAndDelete", "bulkWrite"]) {
    schema.pre(method, function () { throw new Error(`${label} is append-only`); });
  }
  schema.pre("deleteOne", { document: true, query: false }, function () { throw new Error(`${label} is append-only`); });
}
