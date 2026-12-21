import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";

test("owner monthly rent and editable onboarding reuse the scheduler without rewriting history", async t => {
  const ctx = await startTestApp({ EXPENSE_ENC_KEY: "onboarding-agreement-test-only-secret-12345" });t.after(()=>ctx.stop());
  const {default:Vehicle}=await import("../src/models/vehicle.model.js"),{default:Owner}=await import("../src/models/vehicleOwner.model.js");
  const {currentOwnerRentPeriod,generateMonthlyOwnerRent,ownerRentMonth,ownerRentPeriod,reconcileCurrentOwnerRent,vehicleOwnerOnboardingDate}=await import("../src/services/vehicleOwnerRent.service.js");
  await applyVehicleOwnerIndexes(ctx.mongoose.connection.db);
  const admin=await createUserAndLogin(ctx.base),api=client(ctx.base,admin.token),current=currentOwnerRentPeriod();
  const monthKey=period=>`${period.year}-${String(period.month).padStart(2,"0")}`;
  const previous=ownerRentMonth(ownerRentPeriod(current.month,current.year)-1),onboarding=`${monthKey(previous)}-16`;
  const car=await Vehicle.create({vehicleName:"Owner Onboarding Car",vehicleNumber:"AS01OB1001",manufacturer:"Maruti",category:"car",vehicleType:"Hatchback",fuelType:"Petrol",transmission:"Manual",seatingCapacity:5,company:admin.user.id,createdBy:admin.user.id,pricePerDay:1234,createdAt:new Date("2020-01-01T00:00:00+05:30")});
  const command={vehicleId:String(car._id),ownerName:"Agreement Owner",ownerContactNumber:"9876543210",rate:"31000.01",onboardingDate:onboarding,clientRequestId:randomUUID()};
  const ok=(result,status=200)=>{assert.equal(result.status,status,JSON.stringify(result.json));return result.json.data;};
  let profile;
  await t.test("creation stores the agreed rate/date and creates only eligible months",async()=>{
    profile=ok(await api("POST","/vehicle-owners",command),201);assert.equal(profile.recordKind,"PROFILE");assert.equal(profile.rate,31000.01);assert.equal(profile.onboardingDate,onboarding);
    const rows=await Owner.find({vehicleId:car._id,recordKind:{$ne:"PROFILE"}}).sort({year:1,month:1});assert.equal(rows.length,2);
    assert.equal(rows[0].month,previous.month);assert.equal(rows[0].ownerRentTerms.onboardingDate,onboarding);assert.equal(rows[1].rate,31000.01);assert.equal(rows[1].ratePerDay,1234);
    assert.equal(rows[0].actualAmountPaid,0);assert.equal(rows[0].paymentStatus,"UNPAID");
    assert.equal((await Vehicle.findById(car._id).lean()).createdAt.toISOString(),"2019-12-31T18:30:00.000Z");
  });
  await t.test("the owner table/summary count one vehicle and generation/retries are idempotent",async()=>{
    const list=ok(await api("GET",`/vehicle-owners?month=${current.month}&year=${current.year}`));assert.equal(list.length,1);assert.notEqual(list[0]._id,profile._id);
    const summary=ok(await api("GET",`/vehicle-owners/summary?month=${current.month}&year=${current.year}`));assert.equal(summary.totalLinkedVehicles,1);assert.equal(summary.totalPayable,31000.01);
    assert.equal((await api("POST","/vehicle-owners",command)).json.duplicate,true);
    await generateMonthlyOwnerRent();await generateMonthlyOwnerRent();assert.equal(await Owner.countDocuments({vehicleId:car._id}),3);
    const options=ok(await api("GET",`/vehicle-owners/vehicle-options?search=${car.vehicleNumber}`));assert.equal(options[0].ownerOnboardingDate,onboarding);assert.ok(options[0].createdAt);
  });
  await t.test("invalid amounts/dates are rejected without partial assignment",async()=>{
    for(const values of [{rate:-1},{rate:"1.234"},{rate:"bad"},{onboardingDate:"2026-02-30"},{onboardingDate:""},{rate:""}]){
      const result=await api("POST","/vehicle-owners",{...command,...values,clientRequestId:randomUUID()});assert.equal(result.status,400,JSON.stringify(result.json));
    }
    assert.equal(await Owner.countDocuments({vehicleId:car._id}),3);
    for (const field of ["rate", "onboardingDate"]) {
      const body = { ...command, clientRequestId: randomUUID() }; delete body[field];
      assert.equal((await api("POST", "/vehicle-owners", body)).status, 400, `${field} is required`);
    }
    assert.equal(vehicleOwnerOnboardingDate({ onboardingDate: "2026-02-30", createdAt: "2026-01-31T20:00:00Z" }), "2026-02-01");
    assert.equal(vehicleOwnerOnboardingDate({}), null);
  });
  await t.test("editing the agreement preserves past/paid snapshots and changes future rent",async()=>{
    let monthly=await Owner.findOne({vehicleId:car._id,month:current.month,year:current.year});
    monthly.actualAmountPaid=1000;await monthly.save();
    const historical=await Owner.findOne({vehicleId:car._id,month:previous.month,year:previous.year}).lean(),paid=await Owner.findById(monthly._id).lean();
    const detail=ok(await api("GET",`/vehicle-owners/${monthly._id}`));assert.equal(detail.rentAgreement.rate,31000.01);
    const date=`${monthKey(previous)}-12`;
    ok(await api("PATCH",`/vehicle-owners/${monthly._id}`,{version:detail.version,rate:"32000.02",onboardingDate:date,rentAgreementId:detail.rentAgreement._id,rentAgreementVersion:detail.rentAgreement.version}));
    const after=await Owner.findById(monthly._id).lean();
    for(const field of ["rate","carRent","payable","actualAmountPaid","balance","ownerRentTerms","ownerPaymentHistory","newExpenseMade","ratePerDay"])assert.deepEqual(after[field],paid[field],field);
    assert.deepEqual(await Owner.findById(historical._id).lean(),historical);
    const refreshed=ok(await api("GET",`/vehicle-owners/${monthly._id}`));assert.equal(refreshed.rentAgreement.rate,32000.02);assert.equal(refreshed.onboardingDate,date);
    const next=ownerRentMonth(ownerRentPeriod(current.month,current.year)+1);await generateMonthlyOwnerRent({now:new Date(`${monthKey(next)}-02T12:00:00+05:30`)});
    const generated=await Owner.findOne({vehicleId:car._id,month:next.month,year:next.year});assert.equal(generated.rate,32000.02);assert.equal(generated.ownerRentTerms.onboardingDate,date);
    assert.equal((await api("PATCH",`/vehicle-owners/${monthly._id}`,{version:refreshed.version,rate:33000,onboardingDate:date,rentAgreementId:detail.rentAgreement._id,rentAgreementVersion:detail.rentAgreement.version})).status,409);
  });
  await t.test("future onboarding remains visible without rent before the eligible period",async()=>{
    const next=ownerRentMonth(ownerRentPeriod(current.month,current.year)+2),date=`${monthKey(next)}-15`;
    const future=await Vehicle.create({vehicleName:"Future Owner Car",vehicleNumber:"AS01OB1002",manufacturer:"Maruti",category:"car",vehicleType:"Hatchback",fuelType:"Petrol",transmission:"Manual",seatingCapacity:5,company:admin.user.id,createdBy:admin.user.id});
    const saved=ok(await api("POST","/vehicle-owners",{...command,vehicleId:String(future._id),onboardingDate:date,clientRequestId:randomUUID()}),201);
    assert.equal(await Owner.countDocuments({vehicleId:future._id}),1);
    assert.ok(ok(await api("GET",`/vehicle-owners?month=${current.month}&year=${current.year}`)).some(row=>row._id===saved._id));
    await generateMonthlyOwnerRent({now:new Date(`${monthKey(next)}-16T12:00:00+05:30`)});
    const rows=await Owner.find({vehicleId:future._id,recordKind:{$ne:"PROFILE"}});assert.equal(rows.length,1);assert.equal(rows[0].month,next.month);assert.equal(rows[0].ownerRentTerms.onboardingDate,date);
  });
  await t.test("current unpaid reconciliation uses the saved owner date rather than vehicle creation",async()=>{
    const other=await Vehicle.create({vehicleName:"Current Owner Car",vehicleNumber:"AS01OB1003",manufacturer:"Maruti",category:"car",vehicleType:"Hatchback",fuelType:"Petrol",transmission:"Manual",seatingCapacity:5,company:admin.user.id,createdBy:admin.user.id,createdAt:new Date("2020-01-01T00:00:00Z")});
    const date=`${monthKey(current)}-16`,saved=ok(await api("POST","/vehicle-owners",{...command,vehicleId:String(other._id),onboardingDate:date,clientRequestId:randomUUID()}),201);
    let open = await Owner.findOne({vehicleId:other._id,month:current.month,year:current.year});
    open.carRent += 125.50; open.newExpenseMade = 20; open.expenseReimbursement = 10; await open.save();
    let detail=ok(await api("GET",`/vehicle-owners/${saved._id}`));
    ok(await api("PATCH",`/vehicle-owners/${saved._id}`,{version:detail.version,rate:30000,onboardingDate:`${monthKey(current)}-12`,rentAgreementId:detail.rentAgreement._id,rentAgreementVersion:detail.rentAgreement.version}));
    let monthly=await Owner.findOne({vehicleId:other._id,month:current.month,year:current.year});assert.equal(monthly.rate,30000);assert.equal(monthly.ownerRentTerms.onboardingDate,`${monthKey(current)}-12`);
    assert.equal(monthly.carRent,30125.50);assert.equal(monthly.newExpenseMade,20);assert.equal(monthly.expenseReimbursement,10);
    await reconcileCurrentOwnerRent();monthly=await Owner.findById(monthly._id);assert.equal(monthly.ownerRentTerms.onboardingDate,`${monthKey(current)}-12`);
    const history=ok(await api("GET",`/vehicle-owners/${saved._id}/financial-history?view=vehicle&vehicleId=${other._id}&tab=monthly-rents`));assert.equal(history.summary.onboardingDate,`${monthKey(current)}-12`);
  });
  await t.test("a legacy paid settlement can configure a recurring agreement while preserving its bank and revenue snapshots", async () => {
    const legacyCar = await Vehicle.create({ vehicleName: "Legacy Agreement Car", vehicleNumber: "AS01OB1004", manufacturer: "Maruti", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5, company: admin.user.id, createdBy: admin.user.id, pricePerDay: 999 });
    const legacy = ok(await api("POST", "/vehicle-owners", { vehicleId: String(legacyCar._id), ownerName: "Legacy Agreement Owner", ownerContactNumber: "9876543210", ...previous, rate: 21000, carRent: 21000, actualAmountPaid: 1000, ratePerDay: 765, accountNumber: "001234567890" }), 201);
    const before = await Owner.findById(legacy._id).lean();
    const detail = ok(await api("GET", `/vehicle-owners/${legacy._id}`));
    const date = `${monthKey(current)}-15`;
    ok(await api("PATCH", `/vehicle-owners/${legacy._id}`, { version: detail.version, rate: 23000.50, onboardingDate: date, rentAgreementId: detail.rentAgreement._id, rentAgreementVersion: detail.rentAgreement.version }));
    const after = await Owner.findById(legacy._id).lean();
    for (const field of ["rate", "carRent", "payable", "actualAmountPaid", "balance", "ownerRentTerms", "ownerPaymentHistory", "ratePerDay", "maxRevenue"]) assert.deepEqual(after[field], before[field], field);
    const source = await Owner.findOne({ vehicleId: legacyCar._id, recordKind: "PROFILE" });
    assert.equal(String(source.ownerProfileId), legacy._id);
    const generated = await Owner.findOne({ vehicleId: legacyCar._id, ...{ month: current.month, year: current.year } });
    assert.equal(generated.rate, 23000.50); assert.equal(generated.ratePerDay, 765); assert.equal(generated.ownerRentTerms.onboardingDate, date);
    const bank = ok(await api("GET", `/vehicle-owners/${generated._id}?includeBank=true`));
    assert.equal(bank.accountNumber, "001234567890");
    await generateMonthlyOwnerRent({ vehicleId: legacyCar._id });
    assert.equal(await Owner.countDocuments({ vehicleId: legacyCar._id }), 3);
  });
});
