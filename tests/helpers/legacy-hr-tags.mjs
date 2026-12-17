import mongoose from "mongoose";

// Test-only historical storage fixtures. No application authorization, company
// model, assignment resolver or production collection cleanup depends on them.
const fixture = (name, collection) => mongoose.models[name] || mongoose.model(name,
  new mongoose.Schema({}, { strict: false, autoIndex: false, collection }));
export const LegacyHrCompany = fixture("LegacyHrCompanyFixture", "companies");
export const LegacyHrBinding = fixture("LegacyHrBindingFixture", "companyUserBindings");
