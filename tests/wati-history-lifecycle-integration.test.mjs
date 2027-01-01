import {test} from "node:test";
import assert from "node:assert/strict";
import {startTestApp,createUserAndLogin} from "./helpers/harness.mjs";
import {applyLeadManagementIndexes} from "../scripts/migrate-lead-indexes.mjs";
import {applyLeadEventIndexes} from "../scripts/migrate-lead-event-indexes.mjs";
import {applyConversationIndexes} from "../scripts/migrate-lead-conversations.mjs";

test("history completes once, resumes a fenced lease, cancels safely and leaves live processing independent",{timeout:180000},async t=>{
 const channel="a".repeat(24),account="+919876500003",at=new Date(Date.now()-60000).toISOString();
 const ctx=await startTestApp({WATI_HISTORY_SYNC_ENABLED:"true",WATI_HISTORY_API_URL:"https://live-mt-server.wati.io",WATI_HISTORY_API_TOKEN:"test-history-only",WATI_HISTORY_CHANNEL_ID:channel,WATI_HISTORY_PAGE_SIZE:"2",WATI_ENABLED:"true",WATI_PHONE_NUMBER:account,WATI_WEBHOOK_SECRET:"test-lifecycle-receiver-secret-001"});t.after(()=>ctx.stop());
 const db=ctx.mongoose.connection.db;await applyLeadManagementIndexes(db);await applyLeadEventIndexes(db);await applyConversationIndexes(db);
 const owner=await createUserAndLogin(ctx.base,{businessName:"History lifecycle isolated"});process.env.LEAD_INTEGRATION_USER_ID=owner.user.id;
 const [{default:User},{default:Lead},{default:Message},{default:Conversation},{default:Job},history,{historyLeaseFilter}]=await Promise.all([
  import("../src/models/user.model.js"),import("../src/models/vercelLead.model.js"),import("../src/models/leadMessage.model.js"),import("../src/models/leadConversation.model.js"),import("../src/models/leadSyncJob.model.js"),import("../src/integrations/wati-conversation-sync.service.js"),import("../src/integrations/wati-history-job.js")]);
 const user=await User.findById(owner.user.id).lean(),rows=[];
 for(let i=0;i<3;i++){
  rows.push({id:String(i+1).repeat(24),contact_id:`contact-${i}`,channel_type:"whatsapp",channel_id:channel,last_updated:at});
  await Lead.create({company:user._id,createdBy:user._id,source:"wati",mobileNumber:`+91987654320${i}`,externalContactId:`contact-${i}`,externalLeadId:`wati:test:${i}`});
 }
 const calls=[];let held=null,repeated=false,pausedWait=null;
 const http={get:async(url,{params})=>{
  calls.push({route:url.endsWith('/channels')?'channels':url.endsWith('/conversations')?'listing':'messages',page:params.page_number});
  if(url.endsWith('/channels'))return{data:{channels:[{id:channel,channel:'WhatsApp',phone_number:account.slice(1)}]}};
  if(url.endsWith('/conversations'))return{data:{conversation_list:repeated?rows.slice(0,2):rows.slice((params.page_number-1)*2,params.page_number*2),page_number:params.page_number,page_size:2}};
  if(held)await held.promise;
  const id=url.split('/').at(-2);
  return{data:{message_list:[{id:`m-${id}`,conversation_id:id,event_type:'message',owner:false,type:'text',text:'Isolated lifecycle message',created:at}],page_number:params.page_number,page_size:2,channel_id:channel}};
 }};
 const options={http,wait:async ms=>{if(pausedWait&&ms===1100)await pausedWait.promise;},slicePages:2};
 const until=async check=>{const end=Date.now()+10000;while(Date.now()<end){const value=await check();if(value)return value;await new Promise(r=>setTimeout(r,15));}assert.fail('Isolated worker condition timed out');};
 const drain=async()=>{for(let i=0;i<20;i++){const job=await Job.findOne({kind:'wati-conversations'}).lean();if(!['running','queued','stopping'].includes(job.state))return job;const resumed=await history.resumeConversationSync(options);await resumed?.promise;}assert.fail('History failed to reach a finite terminal state');};
 let finished;
 await t.test('bounded slices retain checkpoints and completed jobs never auto-start another account scan',async()=>{
  const run=await history.startConversationSync(user,{},options);await run.promise;
  assert.equal((await Job.findOne({kind:'wati-conversations'})).state,'queued');finished=await drain();
  assert.equal(finished.state,'completed');assert.equal(finished.imported,3);assert.equal(await Message.countDocuments(),3);
  const before=calls.length;await Job.updateOne({_id:finished._id},{$set:{finishedAt:new Date(Date.now()-86400000)}});
  await history.resumeConversationSync(options);await history.resumeConversationSync(options);
  assert.equal(calls.length,before,'terminal recovery makes no WATI requests');
  assert.equal((await Job.findById(finished._id)).runId,finished.runId);
 });
 await t.test('two workers claim one queued job and cannot write through a superseded lease',async()=>{
  await Job.updateOne({_id:finished._id},{$set:{state:'queued',heartbeatAt:new Date(0)}});
  const claims=await Promise.all([history.resumeConversationSync(options),history.resumeConversationSync(options)]);
  assert.equal(claims.filter(Boolean).length,1);await Promise.all(claims.map(value=>value?.promise));await drain();
  const completed=await Job.findById(finished._id).lean();assert.notEqual(completed.leaseToken,finished.leaseToken);
  assert.equal((await Job.updateOne(historyLeaseFilter(finished),{$set:{fetched:999999}})).matchedCount,0);
  assert.notEqual((await Job.findById(finished._id)).fetched,999999);
 });
 await t.test('Stop is database-only and cancellation preserves a resumable checkpoint without more provider requests',async()=>{
  pausedWait={};pausedWait.promise=new Promise(resolve=>{pausedWait.release=resolve;});
  const run=await history.startConversationSync(user,{},options);
  await until(async()=>{const value=await Job.findById(finished._id).lean();return value.checkpoint.index===1&&value.state==='running';});
  const before=calls.length,stopping=await history.stopConversationSync(user);assert.equal(stopping.state,'stopping');assert.equal(calls.length,before);
  pausedWait.release();pausedWait=null;await run.promise;
  const cancelled=await Job.findById(finished._id).lean();assert.equal(cancelled.state,'cancelled');assert.equal(cancelled.checkpoint.index,1);assert.equal(calls.length,before);
  await(await history.startConversationSync(user,{resume:true},options)).promise;assert.equal((await drain()).state,'completed');assert.equal(await Message.countDocuments(),3);
 });
 await t.test('a repeated conversation page terminates at a retained checkpoint',async()=>{
  repeated=true;await(await history.startConversationSync(user,{}, {...options,slicePages:100})).promise;
  const failed=await Job.findById(finished._id).lean();assert.equal(failed.state,'failed');assert.match(failed.error,/repeated an earlier history page/);assert.equal(failed.checkpoint.listPage,2);
  assert.equal(await Message.countDocuments(),3);repeated=false;
 });
 await t.test('cancelled history does not disable the authenticated incoming webhook or replace customer text',async()=>{
  const response=await fetch(`${ctx.base}/leads/integrations/webhooks/wati?token=test-lifecycle-receiver-secret-001`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({eventType:'message',id:'live-independent',whatsappMessageId:'wamid.live-independent',owner:false,waId:'919876543200',channelPhoneNumber:account.slice(1),senderName:'Customer identity',type:'text',text:'Incoming content remains visible',timestamp:String(Math.floor(Date.now()/1000))})});
  assert.equal(response.status,200);const saved=await Message.findOne({providerRecordId:'live-independent'}).lean();
  assert.equal(saved.direction,'incoming');assert.equal(saved.text,'Incoming content remains visible');assert.equal(saved.historical,false);
  assert.equal(await Conversation.countDocuments({phoneNumber:'+919876543200'}),1);assert.equal((await Job.findById(finished._id)).state,'failed');
 });
 await t.test('system events stay stored but never replace real message previews or unread counts',async()=>{
  const store=await import('../src/integrations/wati-history-store.js'),service=await import('../src/services/leadConversation.service.js'),{leadManagementScope}=await import('../src/services/leadManagement.service.js');
  const conversation=await Conversation.findOne({phoneNumber:'+919876543200'}).lean();
  const target={user,config:{channelId:channel},channel:{account,workspace:conversation.watiHistory.workspace}},resolved={row:rows[0],phone:conversation.phoneNumber,lead:conversation.lead,scope:await leadManagementScope(user)};
  const system={id:'system-latest',event_type:'ticketUpdated',event_description:'Ticket updated',created:new Date().toISOString()};
  const before=await service.unreadFor([user._id],[conversation]);
  await store.saveHistoryPage(target,resolved,[system],true);
  const event=await Message.findOne({providerRecordId:'system-latest'}).lean();assert.equal(event.direction,'system');
  assert.equal((await Conversation.findById(conversation._id)).lastMessage.preview,'Incoming content remains visible');
  await Conversation.updateOne({_id:conversation._id},{$set:{lastMessageAt:event.sentAt,lastMessage:{id:event._id,type:'system',direction:'system',preview:'Ticket updated',status:'received'}}});
  await store.saveHistoryPage(target,resolved,[system],true);
  assert.equal((await Conversation.findById(conversation._id)).lastMessage.preview,'Incoming content remains visible','older system previews are repaired from stored real messages');
  assert.equal(await Message.countDocuments({providerRecordId:'system-latest'}),1);
  assert.deepEqual(await service.unreadFor([user._id],[conversation]),before);
 });
 await t.test('a superseded storage lease rolls back messages and conversation metadata atomically',async()=>{
  const store=await import('../src/integrations/wati-history-store.js'),{leadManagementScope}=await import('../src/services/leadManagement.service.js');
  const conversation=await Conversation.findOne({phoneNumber:'+919876543200'}).lean(),job=await Job.findById(finished._id).lean();
  await Job.updateOne({_id:job._id},{$set:{state:'running',leaseToken:'new-owner'}});
  const before=await Conversation.findById(conversation._id).lean(),count=await Message.countDocuments();
  const target={user,config:{channelId:channel},channel:{account,workspace:conversation.watiHistory.workspace}},resolved={row:rows[0],phone:conversation.phoneNumber,lead:conversation.lead,scope:await leadManagementScope(user)};
  await assert.rejects(store.saveHistoryPage(target,resolved,[{id:'stale-worker-message',event_type:'message',owner:false,type:'text',text:'Must roll back',created:new Date().toISOString()}],true,{id:job._id,runId:job.runId,leaseToken:'old-owner',checkpoint:{listPage:99}}),/history_job_lease_lost/);
  assert.equal(await Message.countDocuments(),count);assert.deepEqual(await Conversation.findById(conversation._id).lean(),before);
  assert.notEqual((await Job.findById(job._id)).checkpoint.listPage,99);
 });
});
