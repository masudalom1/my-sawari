// Isolated after-implementation benchmark. The existing harness replaces every connection and
// external service before importing the real Express application. No live API.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {startTestApp,createUserAndLogin} from '../tests/helpers/harness.mjs';
import {explainSummary} from './lib/explainSummary.mjs';
const output=process.argv[2];if(!output)throw Error('Output path required');
const report={capturedAt:new Date().toISOString(),mode:'Real Express controllers, isolated MongoMemoryReplSet, synthetic data, existing declared indexes; sequential after-implementation samples; no production access',operations:[],plans:[],inventory:[]};
let ctx,active=null;const commands=new Map();
try{
 ctx=await startTestApp({PERF_SERVER_TIMING:'on',PAYMENTS_SCOPE_BY_COMPANY:'true',DASHBOARD_CACHE:'off'},{monitorCommands:true});
 assert.equal(ctx.mongoose.connection.name,'mysawari_test');assert.ok(['127.0.0.1','localhost'].includes(ctx.mongoose.connection.host));
 const login=await createUserAndLogin(ctx.base),owner=new ctx.mongoose.Types.ObjectId(login.user.id||login.user._id),token=login.token;
 const [{default:Payment},{default:Booking},{default:Vehicle},{default:Handover},{default:Return},{default:Maintenance}]=await Promise.all([import('../src/models/paymentHistory.model.js'),import('../src/models/booking.model.js'),import('../src/models/vehicle.model.js'),import('../src/models/handover.model.js'),import('../src/models/vehicleReturn.model.js'),import('../src/models/maintenance.model.js')]);
 for(const Model of [Payment,Booking,Vehicle,Handover,Return,Maintenance]){
  await Model.createIndexes();report.inventory.push({model:Model.modelName,collection:Model.collection.name,indexes:(await Model.collection.indexes()).map(({name,key,unique})=>({name,key,unique:name==='_id_'||!!unique}))});
 }
 const mongo=ctx.mongoose.connection.getClient();
 mongo.on('commandStarted',e=>{if(!active)return;const c=e.command,name=e.commandName;const collection=typeof c[name]==='string'?c[name]:c.collection;if(!collection||!['find','getMore','aggregate','distinct','count','update','findAndModify'].includes(name))return;
  const item={command:name,collection,start:performance.now(),record:active};commands.set(e.requestId,item);
  if(['find','aggregate','distinct','count'].includes(name))active.queries.push({collection,command:name,filter:c.filter||c.query,pipeline:c.pipeline,projection:c.projection,sort:c.sort,limit:c.limit});
 });
 mongo.on('commandSucceeded',e=>{const c=commands.get(e.requestId);if(!c)return;commands.delete(e.requestId);const batch=e.reply.cursor?.firstBatch||e.reply.cursor?.nextBatch;const row={command:c.command,collection:c.collection,durationMs:Number(e.duration)||0,returnedDocuments:batch?.length??0,finishedMs:performance.now()-c.record.start};c.record.commands.push(row);if(['update','findAndModify'].includes(c.command))c.record.lastWriteFinishedMs=row.finishedMs;});
 mongo.on('commandFailed',e=>{const c=commands.get(e.requestId);if(c){commands.delete(e.requestId);c.record.failedCommands=(c.record.failedCommands||0)+1;}});
 const seenPlans=new Set();
 const measure=async(label,path,body)=>{
  const record={label,method:body?'POST':'GET',path:path.replace(/[a-f\d]{24}/gi,':id'),start:performance.now(),commands:[],queries:[]};active=record;
  const response=await fetch(ctx.base+path,{method:record.method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
  const headersMs=performance.now()-record.start,text=await response.text(),data=JSON.parse(text),wallMs=performance.now()-record.start;active=null;
  assert.equal(response.status,200,label+': '+(data.message||data.error||''));assert.notEqual(data.ledgerError,true);
  const byCollection={};for(const c of record.commands){const k=c.collection+':'+c.command;const group=byCollection[k]||={commands:0,driverMs:0,returnedDocuments:0};group.commands++;group.driverMs+=c.durationMs;group.returnedDocuments+=c.returnedDocuments;}
  report.operations.push({label,paymentDocuments:await Payment.estimatedDocumentCount(),method:record.method,headersMs,wallMs,serverTiming:response.headers.get('server-timing'),payloadBytes:Buffer.byteLength(text),returnedRows:data.rows?.length??data.data?.length??data.payments?.length??data.bookings?.length??data.vehicles?.length??null,commandCount:record.commands.length,driverCommandMs:record.commands.reduce((n,c)=>n+c.durationMs,0),...(body?{writeCommandCompletedMs:record.lastWriteFinishedMs??null,postWriteToResponseMs:record.lastWriteFinishedMs==null?null:wallMs-record.lastWriteFinishedMs}:{}),byCollection});
  // Representative exact controller-read plans. Captured synthetic predicates
  // stay only in memory; output contains stages/counts/timings, never IDs/data.
  for(const q of record.queries){if(!['paymenthistories','bookings','handovers','vehicles'].includes(q.collection))continue;const key=label+':'+q.collection+':'+q.command;if(seenPlans.has(key))continue;seenPlans.add(key);
   try{let plan;if(q.command==='aggregate')plan=await ctx.mongoose.connection.db.command({explain:{aggregate:q.collection,pipeline:q.pipeline,cursor:{},allowDiskUse:true,maxTimeMS:10000},verbosity:'executionStats'});else if(q.command==='find')plan=await ctx.mongoose.connection.db.command({explain:{find:q.collection,filter:q.filter||{},...(q.projection?{projection:q.projection}:{}),...(q.sort?{sort:q.sort}:{}),...(q.limit?{limit:q.limit}:{}),maxTimeMS:10000},verbosity:'executionStats'});if(plan)report.plans.push({label,collection:q.collection,command:q.command,...explainSummary(plan)});}catch{report.plans.push({label,collection:q.collection,command:q.command,unavailable:true});}
  }
  console.log(JSON.stringify({label,wallMs,payloadBytes:Buffer.byteLength(text),commands:record.commands.length}));return data;
 };
 const oid=()=>new ctx.mongoose.Types.ObjectId();const vehicleIds=Array.from({length:12},oid);const now=new Date(),day=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);const today=new Date(`${day}T08:00:00+05:30`);
 await Vehicle.collection.insertMany(vehicleIds.map((_id,i)=>({_id,company:owner,createdBy:owner,vehicleName:`Fixture ${i}`,vehicleNumber:`TEST${i}`,isDeleted:false,status:'available',category:'car',pricePerDay:600,payments:[],createdAt:now,updatedAt:now})));
 let inserted=0;const allCash=[],allUpi=[];
 for(const size of [1200,6000]){
  const payments=[],bookings=[],handovers=[];
  for(let i=inserted;i<size;i+=4){const b=oid(),h=oid(),vehicleId=vehicleIds[(i/4)%vehicleIds.length],vehicleIndex=vehicleIds.indexOf(vehicleId),date=new Date(today.getTime()-(i%5===0?30*86400000:0)),end=new Date(date.getTime()+86400000);bookings.push({_id:b,company:owner,createdBy:owner,bookingCode:`FIX${i}`,customerName:`Fixture ${i}`,mobileNumber:`9${String(i).padStart(9,'0')}`,vehicleId,vehicleName:`Fixture ${vehicleIndex}`,vehicleNumber:`TEST${vehicleIndex}`,fromDate:date,toDate:end,pickupTime:'08:00 AM',dropTime:'08:00 AM',totalDays:1,status:'active',isDeleted:false,handover:h,payment:{vehicleRent:600,totalAmount:600},createdAt:date,updatedAt:date});
   handovers.push({_id:h,company:owner,createdBy:owner,bookingId:b,isDeleted:false,handoverStatus:'active',customer:{fullName:`Fixture ${i}`,mobileNumber:`9${String(i).padStart(9,'0')}`},vehicle:{vehicleId,vehicleName:`Fixture ${vehicleIndex}`,vehicleNumber:`TEST${vehicleIndex}`},trip:{pickupDateTime:date,dropDateTime:end,numberOfDays:1},payment:{totalFare:600,totalAmount:600,balanceAmount:0},createdAt:date,updatedAt:date});
   for(let j=0;j<4;j++){const _id=oid(),cash=j%2===0,p={_id,company:owner,createdBy:owner,bookingId:b,handoverId:h,type:['booking','handover','rental','receive'][j],amount:150,paymentMethod:cash?'cash':'gpay',paymentBreakdown:{cash:cash?150:0,gpay:cash?0:150},isCollected:false,collectedAmount:0,collectedPhonePe:0,collectionHistory:[],paymentDate:date,createdAt:date,updatedAt:date,customer:{fullName:`Fixture ${i}`,mobileNumber:`9${String(i).padStart(9,'0')}`},vehicle:{vehicleId,vehicleName:`Fixture ${vehicleIndex}`,vehicleNumber:`TEST${vehicleIndex}`},booking:{fromDate:date,toDate:end,bookingAmount:150},__v:0};payments.push(p);(cash?allCash:allUpi).push(_id);}
  }
  await Booking.collection.insertMany(bookings);await Handover.collection.insertMany(handovers);for(let i=0;i<payments.length;i+=500)await Payment.collection.insertMany(payments.slice(i,i+500));inserted=size;
  await measure('All Bookings '+size,'/dashboard/payments/booking?page=1&limit=50&sortBy=createdAt&sortOrder=desc');
  for(const [label,path] of [['Revenue vehicles','/dashboard/import'],['Revenue payments','/dashboard/payments/import?view=revenue'],['Revenue bookings','/dashboard/bookings/import?view=revenue'],['Revenue maintenance','/dashboard/maintenance/timeline']])await measure(label+' '+size,path);
  for(const [kind,url] of [['Cash','cash'],['UPI','upi']])for(const section of ['page','summary'])await measure(`${kind} ${section} ${size}`,`/dashboard/payments-history/${url}?tab=today&dateType=payment&limit=25&page=1&section=${section}`);
  const view={tab:'today',dateType:'payment',limit:'25',page:'1',month:'',date:'',search:''};
  for(const withView of [false,true]){
   const cash=allCash.pop(),upi=allUpi.pop();
   await measure(`Cash confirmation ${withView==='page'?'website page view':withView?'combined view':'write only'} ${size}`,`/dashboard/payments-history/cash/${cash}/collect`,{amount:150,expectedCollectedAmount:0,...(withView?{view:{...view,...(withView==='page'?{section:'page'}:{})}}:{})});
   await measure(`UPI confirmation ${withView==='page'?'website page view':withView?'combined view':'write only'} ${size}`,`/dashboard/payments-history/upi/${upi}/verify`,{channel:'gpay',amount:150,expectedVerifiedAmount:0,expectedMethod:'gpay',confirmed:true,...(withView?{view:{...view,method:'all',...(withView==='page'?{section:'page'}:{})}}:{})});
  }
 }
 report.externalServiceCalls={wati:ctx.watiCalls.length,uploads:ctx.cloudinary.uploads};
 report.caveat='Driver times are summed command/round-trip durations, not CPU or Mongo server execution time, and overlap where operations run concurrently. executionStats is reported separately. One sample per operation/scale; no latency percentile or deployed improvement. Cache disabled to expose underlying work; no live changes.';
 fs.writeFileSync(output,JSON.stringify(report,null,2));
}finally{active=null;await ctx?.stop();}

