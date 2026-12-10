// Configured database: collection/index metadata only. No document reads or DDL.
import 'dotenv/config';
import fs from 'node:fs';
import mongoose from 'mongoose';
const out=process.argv[2];if(!out)throw Error('Output required');
const c=new mongoose.mongo.MongoClient(process.env.MONGO_URI,{maxPoolSize:1,minPoolSize:0,serverSelectionTimeoutMS:10000,socketTimeoutMS:10000});
const result={capturedAt:new Date().toISOString(),mode:'Configured database treated as production; collection/index metadata only; no document read, profiling or DDL',collections:[]};
try{await c.connect();const db=c.db();for(const name of ['paymenthistories','bookings','handovers','vehiclereturns','vehicles']){try{const indexes=await db.collection(name).indexes();result.collections.push({collection:name,indexes:indexes.map(({name,key,unique,partialFilterExpression,expireAfterSeconds})=>({name,key,unique:name==='_id_'||!!unique,partial:!!partialFilterExpression,...(expireAfterSeconds===undefined?{}:{expireAfterSeconds})}))});}catch{result.collections.push({collection:name,status:'metadata_unavailable'});}}result.status='completed';}catch{result.status='connection_unavailable';}finally{await c.close();fs.writeFileSync(out,JSON.stringify(result,null,2));console.log(JSON.stringify({status:result.status,collections:result.collections.length}));}


