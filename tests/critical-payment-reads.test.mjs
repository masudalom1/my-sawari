import {test} from 'node:test';
import assert from 'node:assert/strict';
import {startTestApp,client,createUserAndLogin} from './helpers/harness.mjs';

test('collection confirmations invalidate payment dependencies without unrelated catalogs',async t=>{
 const ctx=await startTestApp();t.after(()=>ctx.stop());
 const {topicsForWriteRequest}=await import('../src/realtime/changeFeed.js');
 for (const path of ['/api/v1/dashboard/payments-history/cash/fixture/collect','/api/v1/dashboard/payments-history/upi/fixture/verify?audit=1']) assert.deepEqual(topicsForWriteRequest(path),['payments']);
 assert.ok(topicsForWriteRequest('/api/v1/bookings/fixture').includes('bookings'));
});

test('UPI Mongo candidates include every supported legacy spelling and Unicode separator',async t=>{
 const ctx=await startTestApp();t.after(()=>ctx.stop());
 const {token,user}=await createUserAndLogin(ctx.base),api=client(ctx.base,token);
 const {default:Payment}=await import('../src/models/paymentHistory.model.js');
 const {normalizePaymentMethod}=await import('../shared/paymentReporting.mjs');
 const owner=new ctx.mongoose.Types.ObjectId(user.id),oid=()=>new ctx.mongoose.Types.ObjectId();
 const spellings=['Google Pay',' G\u00a0P_A-Y ','\ufeffPhone\u3000Pe\ufeff','razor-pay','\u1680m_i-x_e_d\u2029','MIX','cash','not a method',null,42,['gpay']];
 const docs=spellings.map(paymentMethod=>({_id:oid(),bookingId:oid(),company:owner,createdBy:owner,type:'booking',amount:100,paymentMethod,
   paymentBreakdown:normalizePaymentMethod(paymentMethod)==='mixed'?{cash:50,gpay:50}:{},customer:{fullName:'Regex fixture'},createdAt:new Date()}));
 await Payment.collection.insertMany(docs);
 const result=await api('GET','/dashboard/payments-history/upi?tab=all&dateType=created');
 assert.equal(result.status,200);
 const expected=docs.filter(p=>['phonepe','gpay','razorpay','mixed'].includes(normalizePaymentMethod(p.paymentMethod))).map(p=>String(p._id)).sort();
 assert.deepEqual(result.json.data.map(p=>p._id).sort(),expected);
});

test('compact collection summaries preserve complete-view facets and verified audit semantics', async t => {
 const ctx = await startTestApp({PAYMENTS_SCOPE_BY_COMPANY:'true'}); t.after(()=>ctx.stop());
 const {token,user} = await createUserAndLogin(ctx.base), api = client(ctx.base, token);
 const {default:Payment} = await import('../src/models/paymentHistory.model.js');
 const oid = ()=>new ctx.mongoose.Types.ObjectId(), owner = new ctx.mongoose.Types.ObjectId(user.id);
 const today = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
 const date = new Date(`${today}T12:00:00+05:30`);
 const audit = (channel,amount,extra={})=>({channel,amount,collectedAt:date,collectedBy:owner,...extra});
 await Payment.collection.insertMany([
  {paymentMethod:'cash',amount:125.25,collectedAmount:25.25,collectionHistory:[audit('cash',25.25)]},
  {paymentMethod:'cash',amount:99.99,isCollected:true},
  {paymentMethod:'mixed',amount:300,paymentBreakdown:{cash:100,phonePe:100,gpay:100},collectedAmount:25,collectedPhonePe:100,collectionHistory:[audit('cash',25),audit('phonepe',100)]},
  {paymentMethod:'Google Pay',amount:75,collectedAmount:25,collectionHistory:[audit('gpay',25)]},
  {paymentMethod:'phonepe',amount:100,isPhonePeCollected:true,collectedPhonePe:100,collectionHistory:[]},
  {paymentMethod:'gpay',amount:40,collectionHistory:[audit('gpay',20,{collectedBy:null})]},
  {paymentMethod:'razor-pay',amount:40,collectionHistory:[audit('razorpay',10)]},
  {paymentMethod:'mixed',amount:0,paymentBreakdown:{cash:10,gpay:20}},
 ].map(row=>({_id:oid(),company:owner,bookingId:oid(),createdBy:owner,type:'booking',createdAt:date,paymentDate:date,customPaymentDate:date,
  customer:{fullName:'Compact fixture',mobileNumber:'9000000001'},vehicle:{vehicleName:'Fixture car',vehicleNumber:'TEST123'},transactionId:'1234',upiLast4:['1234'],...row})));
 for (const kind of ['cash','upi']) for (const dateType of ['created','payment','collected']) for (const tab of ['today','yesterday','pending','completed','all']) {
  const methods = kind==='upi' ? ['all','phonepe','gpay','razorpay','mixed'] : ['all'];
  // Pairwise search coverage stays below the real API rate limit; don't
  // disable the limiter merely to exercise the Cartesian product.
  for (const [methodIndex, method] of methods.entries()) {
   const search = ['', 'Compact', '100', '1234'][(methodIndex + ['created','payment','collected'].indexOf(dateType) + ['today','yesterday','pending','completed','all'].indexOf(tab)) % 4];
   const params = new URLSearchParams({tab,dateType,search,...(kind==='upi'?{method}:{})});
   const url = `/dashboard/payments-history/${kind}?${params}`;
   const full = await api('GET',url), compact = await api('GET',url+'&section=summary');
   assert.equal(full.status,200); assert.equal(compact.status,200);
   for (const key of ['total','summary','stats',...(kind==='upi'?['methodTotals']:['cashTotal'])]) assert.deepEqual(compact.json[key],full.json[key],`${kind}/${dateType}/${tab}/${method}/${search}/${key}`);
  }
 }
});

test('Revenue booking projection preserves every engine input, including walk-ins and resolved status', async t=>{
 const ctx=await startTestApp(); t.after(()=>ctx.stop());
 const {token,user}=await createUserAndLogin(ctx.base),api=client(ctx.base,token);
 const [{default:Booking},{default:Handover},{default:Vehicle}]=await Promise.all([import('../src/models/booking.model.js'),import('../src/models/handover.model.js'),import('../src/models/vehicle.model.js')]);
 const oid=()=>new ctx.mongoose.Types.ObjectId(),v=oid(),b=oid(),owner=new ctx.mongoose.Types.ObjectId(user.id);
 await Vehicle.collection.insertOne({_id:v,isDeleted:false,vehicleName:'Current name',vehicleNumber:'TEST'});
 await Booking.collection.insertOne({_id:b,company:owner,vehicleId:v,isDeleted:false,status:'active',fromDate:new Date('2026-11-01'),toDate:new Date('2026-11-03'),pickupTime:'08:00 AM',dropTime:'09:00 AM',totalDays:2,payment:{totalAmount:2000,vehicleRent:1800},customerName:'Fixture',mobileNumber:'9000000001'});
 await Handover.collection.insertMany([
  {_id:oid(),bookingId:b,isDeleted:false,handoverStatus:'returned',trip:{dropDateTime:new Date('2026-11-03')},returnDetails:{returnedAt:new Date('2026-11-03')},createdAt:new Date('2026-11-01')},
  {_id:oid(),bookingId:null,isDeleted:false,handoverStatus:'active',customer:{fullName:'Walk-in',mobileNumber:'9000000002'},vehicle:{vehicleId:v,vehicleName:'Snapshot',vehicleNumber:'TEST'},trip:{pickupDateTime:new Date('2026-11-01'),dropDateTime:new Date('2026-11-04'),numberOfDays:3},payment:{totalAmount:3000,vehicleRent:2500},createdAt:new Date('2026-11-01')}
 ]);
 const full=await api('GET','/dashboard/bookings/import'),compact=await api('GET','/dashboard/bookings/import?view=revenue');
 assert.equal(full.status,200);assert.equal(compact.status,200);assert.equal(compact.json.count,2);
 const fields=['_id','bookingCode','customerName','mobileNumber','fromDate','toDate','pickupTime','dropTime','totalDays','vehicleId','vehicleName','vehicleNumber','status'];
 const expected=full.json.bookings.map(row=>Object.fromEntries([...fields.map(k=>[k,row[k]]),['payment',Object.fromEntries(['totalAmount','total','bookingAmount','amount'].filter(k=>row.payment?.[k]!==undefined).map(k=>[k,row.payment[k]]))]]));
 assert.deepEqual(compact.json.bookings.map(row=>JSON.parse(JSON.stringify(row))),expected.map(row=>JSON.parse(JSON.stringify(row))));
 assert.ok(JSON.stringify(compact.json).length < JSON.stringify(full.json).length);
});

test('page-only confirmations return committed balances without rebuilding summary views',async t=>{
 const ctx=await startTestApp();t.after(()=>ctx.stop());
 const {token,user}=await createUserAndLogin(ctx.base),api=client(ctx.base,token);
 const {default:Payment}=await import('../src/models/paymentHistory.model.js');
 const owner=new ctx.mongoose.Types.ObjectId(user.id),oid=()=>new ctx.mongoose.Types.ObjectId();
 for (const kind of ['cash','upi']) {
  const payment=await Payment.create({company:owner,bookingId:oid(),createdBy:owner,amount:100,paymentMethod:kind==='cash'?'cash':'gpay',type:'booking'});
  const path=`/dashboard/payments-history/${kind}/${payment._id}/${kind==='cash'?'collect':'verify'}`;
  const view={tab:'pending',limit:'25',page:'1',section:'page'};
  const body=kind==='cash'?{amount:100,expectedCollectedAmount:0,view}:{amount:100,channel:'gpay',confirmed:true,expectedVerifiedAmount:0,expectedMethod:'gpay',view};
  const result=await api('POST',path,body);
  assert.equal(result.status,200);assert.equal(result.json.data.transactionAmount,100);
  assert.equal(result.json.view.success,true);assert.deepEqual(result.json.view.data,[]);
  assert.equal(result.json.view.summary,undefined);assert.equal(result.json.view.total,0);
  assert.equal((await api('POST',path,body)).status,409);
  const saved=await Payment.findById(payment._id).lean();
  assert.equal(saved.collectionHistory.length,1);assert.equal(saved.collectionHistory[0].amount,100);
 }
});
