import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";

test("simplified owner profiles and private documents preserve the existing ledger", async t => {
  const ctx = await startTestApp({ EXPENSE_ENC_KEY: "profile-document-test-only-encryption-key-12345" });
  t.after(() => ctx.stop());
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: Owner } = await import("../src/models/vehicleOwner.model.js");
  const { default: cloudinary } = await import("../src/config/cloudinary.js");
  const { default: axios } = await import("axios");
  const { default: sharp } = await import("sharp");
  const { PERMISSIONS: P } = await import("../shared/rbacPermissionRegistry.mjs");
  await applyVehicleOwnerIndexes(ctx.mongoose.connection.db);
  const admin = await createUserAndLogin(ctx.base), api = client(ctx.base, admin.token);
  const viewer = await createUserAndLogin(ctx.base, { role: "FLEET_MANAGER", businessName: admin.user.businessName });
  const viewApi = client(ctx.base, viewer.token);
  await api("PUT", "/auth/roles/FLEET_MANAGER/permissions", { permissions: { [P.vehicleOwners.view]: true } });
  const car = number => Vehicle.create({ vehicleName: `Profile Car ${number}`, vehicleNumber: `AS01PF${number}`, manufacturer: "Maruti", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5, company: admin.user.id, createdBy: admin.user.id });
  const [v1,v2,v3,v4] = await Promise.all([car("1001"), car("1002"), car("1003"), car("1004")]);
  const personal = vehicle => ({ vehicleId: String(vehicle._id), ownerName: "  Profile Owner  ", ownerContactNumber: "9876543210" });
  const businessDate=(await import("../src/utils/indiaDateRange.js")).currentIndiaDate();
  const contractPersonal = vehicle => ({...personal(vehicle),rate:10000,onboardingDate:businessDate});
  const must = (response, status = 200) => { assert.equal(response.status, status, JSON.stringify(response.json)); return response.json.data; };
  let profile;
  await t.test("legacy unconfigured identities remain readable; new owners require rent and onboarding", async () => {
    assert.equal((await api("POST", "/vehicle-owners", personal(v1))).status,400);
    const legacyId=new ctx.mongoose.Types.ObjectId();
    const legacy=await Owner.create({_id:legacyId,ownerProfileId:legacyId,recordKind:"PROFILE",...personal(v1),createdBy:admin.user.id,updatedBy:admin.user.id});
    profile = must(await api("GET", `/vehicle-owners/${legacy._id}`));
    assert.equal(profile.recordKind, "PROFILE"); assert.equal(profile.ownerName, "Profile Owner");
    const saved = await Owner.collection.findOne({ _id: new ctx.mongoose.Types.ObjectId(profile._id) });
    for (const field of ["month", "year", "rate", "carRent", "payable", "actualAmountPaid", "paymentStatus", "ownerRentTerms"]) assert.equal(saved[field], undefined, field);
    assert.equal((await Vehicle.findById(v1._id).select("+ownerRentSchedule")).ownerRentSchedule, undefined);
    const period = (await import("../src/services/vehicleOwnerRent.service.js")).currentOwnerRentPeriod();
    assert.ok(must(await api("GET", `/vehicle-owners?month=${period.month}&year=${period.year}`)).some(row => row._id === profile._id));
    const summary = must(await api("GET", `/vehicle-owners/summary?month=${period.month}&year=${period.year}`));
    assert.equal(summary.totalPayable, 0); assert.equal(summary.totalLinkedVehicles, 1);
    const history = must(await api("GET", `/vehicle-owners/${profile._id}/financial-history`));
    assert.equal(history.currentSettlement, null); assert.deepEqual(history.settlements, []);
    assert.equal((await api("GET", `/vehicle-owners/${profile._id}/financial-history?view=settlement&vehicleId=${v1._id}&settlementId=${profile._id}`)).status,404);
  });
  await t.test("duplicate active assignment, invalid optional inputs and unauthorized writes are rejected", async () => {
    assert.equal((await api("POST", "/vehicle-owners", contractPersonal(v1))).status, 409);
    assert.equal((await api("POST", "/vehicle-owners", {...personal(v1),month:12,year:2026,rate:31000,carRent:31000})).status,409);
    for (const patch of [{ownerContactNumber:"bad"}, {ownerEmail:"bad"}, {ownerPinCode:"123"}, {accountNumber:123456789}]) assert.equal((await api("POST", "/vehicle-owners", {...contractPersonal(v2),...patch})).status, 400);
    assert.equal((await viewApi("POST", "/vehicle-owners", personal(v2))).status, 403);
    assert.equal((await client(ctx.base)("GET", `/vehicle-owners/${profile._id}/documents/000000000000000000000001`)).status, 401);
    for (const rate of [0,-1,"invalid"]) assert.equal((await api("PATCH",`/vehicle-owners/${profile._id}`,{version:profile.version,month:12,year:2026,rate})).status,400);
  });
  const assets = new Map();
  cloudinary.uploader.upload_stream = (options, callback) => {
    const chunks = [];
    return new Writable({write(chunk, _encoding, next){chunks.push(chunk);next();}, final(next){ assets.set(options.public_id, Buffer.concat(chunks)); ctx.cloudinary.uploadOptions.push(options); callback(null,{public_id:options.public_id});next();}});
  };
  const image = await sharp({create:{width:2,height:2,channels:3,background:"white"}}).png().toBuffer();
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
  const uploadBody = (body, files) => {
    const form = new FormData(); form.append("payload", JSON.stringify(body));
    for (const [bytes,type,name] of files) form.append("documents", new Blob([bytes], {type}),name);
    return form;
  };
  const command = { ...contractPersonal(v2), clientRequestId: randomUUID(), accountNumber: "001234567890", branchName: "  Guwahati Main  ",
    documentConsent: "owner-documents-v1", documents: [{documentType:"aadhaar_front",documentName:"Masked Aadhaar Front",uploadIndex:0},{documentType:"other",documentName:"Owner Agreement",uploadIndex:1}] };
  let owner, detail;
  await t.test("images and PDFs use private storage; references and consent save atomically", async () => {
    owner = must(await api("POST", "/vehicle-owners", uploadBody(command, [[image,"image/png","masked-front.png"],[pdf,"application/pdf","agreement.pdf"]])),201);
    detail = must(await api("GET", `/vehicle-owners/${owner._id}?includeBank=true`));
    assert.equal(detail.accountNumber,"001234567890"); assert.equal(detail.branchName,"Guwahati Main"); assert.equal(detail.documents.length,2);
    assert.doesNotMatch(JSON.stringify(detail),/storageKey|sha256|creationFingerprint|accountNumberEnc/);
    const stored = await Owner.findById(owner._id).select("+documents");
    assert.equal(stored.documents[0].consent.version,"owner-documents-v1");
    for (const options of ctx.cloudinary.uploadOptions) { assert.equal(options.type,"authenticated"); assert.equal(options.resource_type,"raw"); }
    const duplicate = await api("POST", "/vehicle-owners", uploadBody(command, [[image,"image/png","masked-front.png"],[pdf,"application/pdf","agreement.pdf"]]));
    assert.equal(duplicate.status,200); assert.equal(duplicate.json.duplicate,true); assert.equal(assets.size,2);
    assert.equal(await Owner.countDocuments({vehicleId:v2._id,recordKind:"PROFILE"}),1);
    const rows = must(await api("GET","/vehicle-owners"));
    assert.doesNotMatch(JSON.stringify(rows), /accountNumber|documents|storageKey|sha256/);
    assert.equal((await viewApi("GET",`/vehicle-owners/${owner._id}?includeBank=true`)).status,403);
  });
  await t.test("document access is scoped, authenticated and returns protected bytes", async () => {
    const originalGet = axios.get;
    axios.get = async url => {
      const key = [...assets.keys()].find(key => url.includes(key));
      if (!key) throw new Error("Unexpected storage request");
      return {data:assets.get(key)};
    };
    try {
      const document = detail.documents[1];
      const response = await fetch(`${ctx.base}${document.url}`, {headers:{Authorization:`Bearer ${viewer.token}`}});
      assert.equal(response.status,200); assert.equal(response.headers.get("content-type"),"application/pdf");
      assert.match(response.headers.get("content-security-policy"),/sandbox/); assert.match(response.headers.get("cache-control"),/no-store/);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()),pdf);
      assert.equal((await api("GET",`/vehicle-owners/${profile._id}/documents/${document._id}`)).status,404);
    } finally { axios.get = originalGet; }
  });
  await t.test("replacement/removal is versioned, audited, and old uploads are removed", async () => {
    const saved = await api("PATCH",`/vehicle-owners/${owner._id}`, {version:detail.version, clientRequestId:randomUUID(), documentVersion:detail.documentVersion,
      documents:[{_id:detail.documents[1]._id, documentType:"other",documentName:"Owner Agreement"}]});
    must(saved); assert.ok(ctx.cloudinary.destroyed.some(key => key.includes(`/vehicle-owners/${owner._id}/`)));
    const fresh = must(await api("GET",`/vehicle-owners/${owner._id}?includeBank=true`));
    assert.equal(fresh.documents.length,1); assert.equal(fresh.accountNumber,"001234567890");
    assert.equal((await api("PATCH",`/vehicle-owners/${owner._id}`, {version:fresh.version, documentVersion:detail.documentVersion, documents:[]})).status,409);
    const raw = await Owner.findById(owner._id).select("+documentAudit"); assert.equal(raw.documentAudit.filter(item=>item.action==="REMOVE").length,1);
  });
  await t.test("invalid bytes, active PDFs, absent consent and oversize files never save owners", async () => {
    const documents = [{documentType:"pan",documentName:"PAN Card",uploadIndex:0}];
    for (const [bytes,type,consent] of [[Buffer.from("executable"),"image/png",true],[Buffer.from("%PDF-1.4\n/Java#53cript\n%%EOF\n"),"application/pdf",true],[image,"image/png",false],[Buffer.alloc(5*1024*1024+1),"image/png",true]]) {
      const result = await api("POST","/vehicle-owners",uploadBody({...contractPersonal(v3),documents,...(consent && {documentConsent:"owner-documents-v1"})},[[bytes,type,"document.png"]]));
      assert.equal(result.status,400,JSON.stringify(result.json)); assert.equal(await Owner.countDocuments({vehicleId:v3._id}),0);
    }
  });
  await t.test("ordinary failed saves clean uploaded files, and racing submissions cannot duplicate identities", async () => {
    const originalSave = Owner.prototype.save;
    Owner.prototype.save = async function(options) { if (String(this.vehicleId)===String(v3._id)) throw new Error("forced document save failure"); return originalSave.call(this,options); };
    const before = ctx.cloudinary.destroyed.length;
    try { assert.equal((await api("POST","/vehicle-owners",uploadBody({...contractPersonal(v3),documentConsent:"owner-documents-v1",documents:[{documentType:"pan",documentName:"PAN Card",uploadIndex:0}]},[[image,"image/png","pan.png"]]))).status,500); }
    finally { Owner.prototype.save = originalSave; }
    assert.equal(ctx.cloudinary.destroyed.length,before+1); assert.equal(await Owner.countDocuments({vehicleId:v3._id}),0);
    const results = await Promise.all([api("POST","/vehicle-owners",contractPersonal(v4)),api("POST","/vehicle-owners",contractPersonal(v4))]);
    assert.deepEqual(results.map(row=>row.status).sort(),[201,409]); assert.equal(await Owner.countDocuments({vehicleId:v4._id,recordKind:"PROFILE"}),1);
    const concurrent = await car("1005");
    const mixed = await Promise.all([api("POST","/vehicle-owners",contractPersonal(concurrent)),api("POST","/vehicle-owners",{...personal(concurrent),month:12,year:2026,rate:31000,carRent:31000})]);
    assert.deepEqual(mixed.map(row=>row.status).sort(),[201,409]);assert.equal(await Owner.countDocuments({vehicleId:concurrent._id,recordKind:"PROFILE"})<=1,true);
  });
  await t.test("rent is configured explicitly and later personal edits preserve financial snapshots", async () => {
    const period = (await import("../src/services/vehicleOwnerRent.service.js")).currentOwnerRentPeriod();
    const configured = must(await api("PATCH",`/vehicle-owners/${profile._id}`,{version:profile.version,month:period.month,year:period.year,rate:31000,carRent:31000,automaticMonthlyRent:true,accountNumber:"000000123456"}));
    assert.equal(configured.recordKind,"SETTLEMENT"); assert.equal(configured.rate,31000);
    const before = await Owner.collection.findOne({_id:new ctx.mongoose.Types.ObjectId(profile._id)});
    must(await api("PATCH",`/vehicle-owners/${profile._id}`,{version:configured.version,ownerAddress:"  Updated address  "}));
    const after = await Owner.collection.findOne({_id:before._id});
    for(const field of ["rate","carRent","payable","actualAmountPaid","balance","newExpenseMade","ownerRentTerms","ratePerDay","maxRevenue"]) assert.deepEqual(after[field],before[field],field);
    assert.equal(after.ownerAddress,"Updated address"); assert.equal(after.ownerProfileId.toString(),profile._id);
  });
  await t.test("monthly rent management reuses the same owner identity and encrypted bank snapshot", async () => {
    const source = await Owner.findById(profile._id);
    const next = (await import("../src/services/vehicleOwnerRent.service.js")).ownerRentMonth(source.year*12+source.month);
    const saved = must(await api("POST","/vehicle-owners",{...personal(v1),...next,rate:32000,carRent:32000,sourceOwnerId:profile._id,clientRequestId:randomUUID()}),201);
    assert.equal(saved.ownerProfileId,profile._id);assert.equal(saved.rate,32000);
    assert.equal(must(await api("GET",`/vehicle-owners/${saved._id}?includeBank=true`)).accountNumber,"000000123456");
    assert.equal((await Owner.findById(profile._id)).rate,31000);
  });
  await t.test("bank documents respect the independent read and edit grants", async () => {
    const created = must(await api("POST","/vehicle-owners",uploadBody({...contractPersonal(v3),documentConsent:"owner-documents-v1",documents:[{documentType:"bank",documentName:"Cancelled Cheque",uploadIndex:0}]},[[image,"image/png","cheque.png"]])),201);
    const full = must(await api("GET",`/vehicle-owners/${created._id}`));
    assert.equal(full.documents.length,1);
    const hidden = must(await viewApi("GET",`/vehicle-owners/${created._id}`));assert.deepEqual(hidden.documents,[]);
    assert.equal((await viewApi("GET",full.documents[0].url)).status,403);
    await api("PUT","/auth/roles/FLEET_MANAGER/permissions",{permissions:{[P.vehicleOwners.view]:true,[P.vehicleOwners.edit]:true}});
    must(await viewApi("PATCH",`/vehicle-owners/${created._id}`,{version:hidden.version,documentVersion:hidden.documentVersion,documents:[]}));
    const preserved = must(await api("GET",`/vehicle-owners/${created._id}`));assert.equal(preserved.documents.length,1);
    assert.equal((await viewApi("PATCH",`/vehicle-owners/${created._id}`,uploadBody({version:preserved.version,documentVersion:preserved.documentVersion,documentConsent:"owner-documents-v1",documents:[{documentType:"bank",documentName:"Replacement Cheque",uploadIndex:0}]},[[image,"image/png","cheque.png"]]))).status,403);
  });
});
