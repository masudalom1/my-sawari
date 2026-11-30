import mongoose from "mongoose";

const expenseCategorySchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, index: true },
    kind: { type: String, enum: ["main", "sub"], default: "sub", index: true },
    label: { type: String, required: true, trim: true, maxlength: 60 },
    labelNormalized: { type: String, required: true, trim: true },
    mainCategory: { type: String, index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true, autoCreate: false, autoIndex: false },
);

expenseCategorySchema.index({ mainCategory: 1, labelNormalized: 1 }, { unique: true });
expenseCategorySchema.pre("validate", function () {
  if (this.kind === "sub" && !this.mainCategory) this.invalidate("mainCategory", "Main category is required");
  if (this.kind === "main") this.mainCategory = undefined;
});

export default mongoose.models.ExpenseCategory || mongoose.model("ExpenseCategory", expenseCategorySchema);
