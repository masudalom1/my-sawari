// Five bounded, non-mutating query plans. Never export predicates, IDs or data.
import 'dotenv/config';
import fs from 'node:fs';
import mongoose from 'mongoose';
import {explainSummary} from './lib/explainSummary.mjs';
import {PAYMENT_RECEIPT_TYPES} from '../shared/paymentReporting.mjs';
const out=process.argv[2];if(!out)throw Error('Output required');
const report={capturedAt:new Date().toISOString(),mode:'Configured database treated as production; sequential executionStats maxTimeMS=3000; no profiler, mutation or index changes; no document values exported',queries:[]};
const c=new mongoose.mongo.MongoClient(process.env.MONGO_URI,{maxPoolSize:1,minPoolSize:0,serverSelectionTimeoutMS:10000,socketTimeoutMS:10000});
try{await c.connect();const db=c.db(),coll='paymenthistories';
const day=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()),start=new Date(day+'T00:00:00+05:30'),end=new Date(start.getTime()+86400000);
const specs=[['All Bookings default page',{find:coll,filter:{type:'booking'},sort:{createdAt:-1,_id:-1},limit:50,projection:{_id:1,bookingId:1,amount:1,createdAt:1}}],
['All Bookings default total',{aggregate:coll,pipeline:[{$match:{type:'booking'}},{$group:{_id:null,totalAmount:{$sum:'$amount'}}}],cursor:{}}]];
if(process.env.PAYMENTS_SCOPE_BY_COMPANY!=='true'){
 specs.push(['Cash summary root (default deployment scope)',{find:coll,filter:{type:{$ne:'refund'},$or:[{paymentMethod:'cash'},{paymentMethod:'mixed','paymentBreakdown.cash':{$gt:0}}]},projection:{_id:1,amount:1,paymentDate:1,paymentMethod:1,collectionHistory:1}}]);
 specs.push(['UPI summary root (default deployment scope)',{find:coll,filter:{type:{$in:PAYMENT_RECEIPT_TYPES}},projection:{_id:1,amount:1,paymentMethod:1,paymentDate:1,collectionHistory:1}}]);
 specs.push(['UPI payment-date page root (default deployment scope)',{aggregate:coll,pipeline:[{$match:{type:{$in:PAYMENT_RECEIPT_TYPES},$and:[{$or:[{customPaymentDate:{$gte:start,$lt:end}},{paymentDate:{$gte:start,$lt:end}}]}]}},{$set:{_upiEffectivePaymentDate:{$ifNull:['$customPaymentDate','$paymentDate']}}},{$sort:{_upiEffectivePaymentDate:-1,_id:-1}},{$project:{_id:1,amount:1,paymentMethod:1,paymentDate:1,customPaymentDate:1}}],cursor:{},allowDiskUse:true}]);
}else report.scopeLimitation='Collection plans require the authenticated company scope; not guessed or replaced by a client company ID.';
for(const [label,command] of specs){try{const started=performance.now(),plan=await db.command({explain:{...command,maxTimeMS:3000},verbosity:'executionStats'});report.queries.push({label,wallMs:performance.now()-started,...explainSummary(plan),projectionCaveat:'Diagnostic projection is restricted; execution cost can differ from the full controller projection. Filters/sort use the registered default root shapes.'});}catch(e){report.queries.push({label,unavailable:true,code:Number.isInteger(e.code)?e.code:null});}}
report.status='completed';
}catch{report.status='connection_unavailable';}finally{await c.close();fs.writeFileSync(out,JSON.stringify(report,null,2));console.log(JSON.stringify(report));}

