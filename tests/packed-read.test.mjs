import {test} from 'node:test';
import assert from 'node:assert/strict';
import {startTestApp,client,createUserAndLogin} from './helpers/harness.mjs';
import {EventEmitter} from 'node:events';
import {readAbort} from '../src/utils/readAbort.js';

test('read cancellation distinguishes disconnects from completed responses and releases listeners',()=>{
 for(const finished of [false,true]) {
  const res=Object.assign(new EventEmitter(),{writableEnded:finished,destroyed:false});
  const read=readAbort(res);res.emit('close');assert.equal(read.signal.aborted,!finished);
  read.release();assert.equal(res.listenerCount('close'),0);
 }
 const res=Object.assign(new EventEmitter(),{writableEnded:false,destroyed:true});
 const read=readAbort(res);assert.equal(read.signal.aborted,true);read.release();
});

test('packed reads preserve BSON types, missing/null fields, nested objects, arrays and populate',async t=>{
 const ctx=await startTestApp();t.after(()=>ctx.stop());
 const [{default:Payment},{default:Booking},{default:Vehicle},{packedFind,packedPipeline}]=await Promise.all([
  import('../src/models/paymentHistory.model.js'),import('../src/models/booking.model.js'),import('../src/models/vehicle.model.js'),import('../src/utils/packedRead.js')]);
 const oid=()=>new ctx.mongoose.Types.ObjectId(),at=new Date('2026-12-01T06:00:00Z');
 const histories=[undefined,null,[],[{channel:'gpay',amount:10,collectedBy:oid(),collectedAt:at}],[{},null,42,'legacy',{channel:null,amount:0}],{channel:'cash'},'legacy'];
 await Payment.collection.insertMany(histories.map((history,i)=>({_id:oid(),amount:i===0?0:10.25,type:'booking',paymentMethod:'gpay',createdAt:at,
   ...(history===undefined?{}:{collectionHistory:history}),customer:i===0?null:i===1?{}:i===2?'legacy':{fullName:'Fixture',mobileNumber:'9000000000',private:'omit'},
   booking:i===3?[{bookingAmount:100},null]:{bookingAmount:i===4?null:100},paymentBreakdown:{gpay:10.25,other:0},unselected:'omit'})));
 const opts={select:'amount type paymentMethod createdAt customer.fullName customer.mobileNumber booking.bookingAmount paymentBreakdown collectionHistory.channel collectionHistory.amount collectionHistory.collectedBy collectionHistory.collectedAt',sort:{_id:1},batchSize:2};
 const expected=await Payment.find({}).select(opts.select).sort(opts.sort).lean();
 assert.deepEqual(await packedFind(Payment,{},opts),expected);
 assert.deepEqual(await packedFind(Payment,{}, {...opts,sort:{createdAt:1}}),await Payment.find({}).select(opts.select).sort({createdAt:1}).lean());
 const {pipeline}=packedPipeline(Payment,{},opts),raw=await Payment.aggregate(pipeline);
 const size=rows=>rows.reduce((n,r)=>n+ctx.mongoose.mongo.BSON.calculateObjectSize(r),0);
 assert.ok(size(raw)<size(expected),'transport must be smaller without removing data');
 const v=oid();await Vehicle.collection.insertOne({_id:v,vehicleName:'Current label',vehicleNumber:'TEST',private:'omit'});
 await Booking.collection.insertMany([{_id:oid(),vehicleId:v,customerName:'Fixture',fromDate:at},{_id:oid(),vehicleId:oid(),customerName:'Missing ref',fromDate:at}]);
 const populated={select:'_id customerName vehicleId fromDate',populate:{path:'vehicleId',select:'vehicleName vehicleNumber'},sort:{_id:1}};
 assert.deepEqual(await packedFind(Booking,{},populated),await Booking.find({}).select(populated.select).populate(populated.populate).sort(populated.sort).lean());
 assert.deepEqual(await packedFind(Booking,{_id:String(expected[0]._id)},populated),[]);
 const schema=new ctx.mongoose.Schema({name:String,scope:String});
 schema.pre(/^find/,function(){this.where({scope:'allowed'});});
 schema.post('find',function(rows){for(const row of rows)row.reviewed=true;});
 const Scoped=ctx.mongoose.model('PackedScopeFixture',schema);
 await Scoped.collection.insertMany([{name:'Allowed',scope:'allowed'},{name:'Hidden',scope:'other'}]);
 assert.deepEqual(await packedFind(Scoped,{}, {select:'name'}),await Scoped.find({}).select('name').lean());
 assert.equal((await packedFind(Scoped,{}, {select:'name'})).length,1);
 const {token}=await createUserAndLogin(ctx.base),api=client(ctx.base,token);
 const before=await Payment.find({}).sort({_id:1}).lean();
 for(const kind of ['cash','upi']) {
  const original=Payment.collection.aggregate;
  let opened,release,signal;
  const started=new Promise(resolve=>{opened=resolve;});
  Payment.collection.aggregate=function(pipeline,options){
   signal=options.signal;opened();
   return new Promise((resolve,reject)=>{release=()=>{try{resolve(original.call(this,pipeline,options));}catch(e){reject(e);}};});
  };
  const controller=new AbortController();
  const pending=fetch(`${ctx.base}/dashboard/payments-history/${kind}?section=summary&tab=all`,{headers:{Authorization:`Bearer ${token}`},signal:controller.signal}).catch(error=>error);
  try {
   await Promise.race([started,new Promise((_,reject)=>setTimeout(()=>reject(Error('Read did not start')),5000))]);
   assert.ok(signal instanceof AbortSignal,'only the internal GET signal reaches MongoDB');
   controller.abort();await pending;
   for(let i=0;i<100&&!signal.aborted;i++)await new Promise(resolve=>setTimeout(resolve,10));
   assert.equal(signal.aborted,true,'disconnected reads must stop instead of competing with the next page');
  } finally {controller.abort();release?.();Payment.collection.aggregate=original;}
  assert.equal((await api('GET',`/dashboard/payments-history/${kind}?section=summary&tab=all`)).status,200);
 }
 assert.deepEqual(await Payment.find({}).sort({_id:1}).lean(),before,'GET cancellation never changes payment records');
});
