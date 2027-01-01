import { test } from "node:test";
import assert from "node:assert/strict";
import { watiHistoryConfig, fetchHistoryMessages, historyMessage } from "../src/integrations/wati-history.client.js";
import { startTestApp, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { applyConversationIndexes } from "../scripts/migrate-lead-conversations.mjs";

const channel = "a".repeat(24), conversationId = "b".repeat(24), phone = "+919876500002", account = "+919876500003";
const env = { WATI_HISTORY_SYNC_ENABLED: "true", WATI_HISTORY_API_URL: "https://live-mt-server.wati.io", WATI_HISTORY_API_TOKEN: "fixture-history-pages", WATI_HISTORY_CHANNEL_ID: channel, WATI_HISTORY_PAGE_SIZE: "2" };
const at = "2026-12-01T11:00:00Z", row = { id: conversationId, contact_id: "pages-contact", channel_type: "whatsapp", channel_id: channel, last_updated: at };
const msg = (id, extra = {}) => ({ id, event_type: "message", conversation_id: conversationId, type: "text", owner: false, text: "Isolated test fixture", created: at, ...extra });

test("live-shaped oversized broadcast pages and nullable optional fields preserve pagination and channel validation", async () => {
  const config = { ...watiHistoryConfig(env), pageSize: 50 };
  for (const [page, length, more] of [[1,50,true],[2,100,true],[3,59,true],[4,0,false]]) {
    const rows = Array.from({length}, (_,n) => ({ id:`broadcast-${page}-${n}`, event_type:"broadcastMessage", created:at, final_text:null, status_string:"READ", unused_optional:null }));
    const data = await fetchHistoryMessages(config, conversationId, page, {get:async()=>({data:{message_list:rows,page_number:String(page),page_size:50,channel_id:channel}})});
    assert.equal(data.rows.length,length); assert.equal(data.more,more);
    assert.ok(!length || data.rows.every(item=>historyMessage(item,conversationId)?.type==="template"));
  }
  for (const fields of [{message_list:null},{page_number:2},{page_number:true},{page_size:[50]},{page_size:30},{message_list:Array(1001).fill(msg("too-many"))}]) {
    await assert.rejects(fetchHistoryMessages(config,conversationId,1,{get:async()=>({data:{message_list:[],page_number:1,page_size:50,channel_id:channel,...fields}})}),{historyCode:"invalid_page"});
  }
  const wrong = { get:async()=>({data:{message_list:[],page_number:1,page_size:50,channel_id:"other-channel"}}) };
  await assert.rejects(fetchHistoryMessages(config,conversationId,1,wrong),{historyCode:"channel_mismatch"});
});

test("message types, replies, reactions, system events and unfamiliar fields keep the provider's available content", () => {
  for (const type of ["text","image","video","audio","document","interactive","reaction"]) {
    const item=historyMessage(msg(type,{type,reply_context_id:"wamid.reply",operator_name:null,optional_extension:{unfamiliar:true}}),conversationId);
    assert.equal(item.type,type); assert.equal(item.replyTo,"wamid.reply"); assert.equal(+item.sentAt,+new Date(at));
  }
  const unknown=historyMessage(msg("future",{type:"futureMessage",text:"Original unknown-type content"}),conversationId);
  assert.equal(unknown.type,"unsupported"); assert.equal(unknown.text,"Original unknown-type content"); assert.equal(unknown.historyMessageType,"futureMessage");
  const system=historyMessage(msg("ticket",{event_type:"ticket",owner:undefined,event_description:"Ticket was updated",text:null}),conversationId);
  assert.equal(system.type,"system"); assert.equal(system.direction,"system"); assert.equal(system.text,"Ticket was updated");
  assert.equal(historyMessage(msg("optional",{event_type:"ticket",detailed_event_description:{unknown:true},event_description:"Available description"}),conversationId).text,"Available description");
  assert.equal(historyMessage(msg("fallback",{timestamp:"invalid",created:at}),conversationId).sentAt.toISOString(),new Date(at).toISOString());
  assert.equal(historyMessage(msg("invalid",{timestamp:null,created:null}),conversationId),null);
});

test("oversized-page jobs, durable invalid-record recovery, safe retries and repeated-page detection", {timeout:180000}, async t => {
  const ctx=await startTestApp(env); t.after(()=>ctx.stop());
  const db=ctx.mongoose.connection.db;
  await applyLeadManagementIndexes(db); await applyLeadEventIndexes(db); await applyConversationIndexes(db);
  const owner=await createUserAndLogin(ctx.base,{businessName:"History Page Fleet"}); process.env.LEAD_INTEGRATION_USER_ID=owner.user.id;
  const [{default:Lead},{default:Conversation},{default:Message},{default:Event},{default:Job},history]=await Promise.all([
    import("../src/models/vercelLead.model.js"),import("../src/models/leadConversation.model.js"),import("../src/models/leadMessage.model.js"),import("../src/models/leadMessageEvent.model.js"),import("../src/models/leadSyncJob.model.js"),import("../src/integrations/wati-conversation-sync.service.js")]);
  const user={_id:owner.user.id,role:"SUPER_ADMIN",businessName:"History Page Fleet"};
  const lead=await Lead.create({company:owner.user.id,createdBy:owner.user.id,source:"wati",mobileNumber:phone,externalContactId:row.contact_id,remarksFeedback:"Keep manual remarks",status:"Booking Confirmed"});
  const thread=await Conversation.create({businessName:user.businessName,company:owner.user.id,provider:"wati",account,phoneNumber:phone,lead:lead._id,lastMessageAt:at,archivedAt:new Date(at),watiHistory:{workspace:`https://live-mt-server.wati.io|${channel}`,channelId:channel,conversationId,contactId:row.contact_id,complete:false}});
  const before=await Lead.collection.findOne({_id:lead._id}), pages=[];
  const store=await import('../src/integrations/wati-history-store.js');
  const knownWithoutContact=await store.resolveHistoryConversation({...row,contact_id:null},{user,config:watiHistoryConfig(env),channel:{account,workspace:`https://live-mt-server.wati.io|${channel}`}});
  assert.equal(knownWithoutContact.phone,phone,"a nullable contact ID does not discard an already verified conversation");
  let failure=false,repeated=false;
  const pageRows=page=>page===1?[msg("one"),msg("two")]:page===2?[msg("template",{event_type:"broadcastMessage",owner:undefined,final_text:"Template fixture",status_string:"READ"}),msg("future",{type:"futureType"}),msg("future",{type:"futureType"}),msg("system",{event_type:"ticket",owner:undefined,text:null,event_description:"System fixture"}),msg(null)]:page===3?[msg("three"),msg("four")]:[];
  const http={get:async(url,{params})=>{
    if(url.endsWith("/channels"))return{data:{channels:[{id:channel,channel:"WhatsApp",phone_number:account}]}};
    if(url.endsWith("/conversations"))return{data:{conversation_list:[row],page_number:params.page_number,page_size:2}};
    pages.push(params.page_number);
    if(failure&&params.page_number===2)throw{response:{status:403}};
    return{data:{message_list:repeated&&params.page_number===2?pageRows(1):pageRows(params.page_number),page_number:params.page_number,page_size:2,channel_id:channel}};
  }};
  const options={http,wait:async()=>{}};
  failure=true;
  await(await history.startConversationSync(user,{conversation:String(thread._id)},options)).promise;
  let job=await Job.findOne({kind:"wati-conversations"}).lean();
  assert.equal(job.state,"failed");assert.equal(job.checkpoint.messagePage,2);assert.equal(await Message.countDocuments(),2);
  failure=false;pages.length=0;
  await(await history.startConversationSync(user,{conversation:String(thread._id),resume:true},options)).promise;
  job=await Job.findById(job._id).lean();
  assert.deepEqual(pages,[2,3,4]);assert.equal(job.state,"partially_completed");assert.equal(job.imported,7);assert.equal(job.fetched,9);assert.equal(job.skipped,2);
  assert.equal(job.breakdown.duplicates,1);assert.equal(job.breakdown.invalid,1);assert.equal(job.breakdown.unsupported,1);assert.equal(job.breakdown.systemEvents,1);
  const issue=await Event.findOne({status:"history_unresolved"}).lean();assert.equal(issue.historyIssue.reason,"invalid_identifier");assert.equal(issue.historyIssue.page,2);assert.equal(issue.historyIssue.record.id,null);
  assert.equal((await Conversation.findById(thread._id)).lastIncomingSavedAt,null);assert.ok((await Conversation.findById(thread._id)).archivedAt);
  assert.deepEqual(await Lead.collection.findOne({_id:lead._id}),before);
  pages.length=0;await(await history.startConversationSync(user,{},options)).promise;
  assert.deepEqual(pages,[1,2,3,4]);assert.equal(await Message.countDocuments(),7);assert.equal(await Event.countDocuments({status:"history_unresolved"}),1);
  job=await Job.findById(job._id).lean();assert.equal(job.imported,0);assert.equal(job.breakdown.unchanged,7);
  repeated=true;await(await history.startConversationSync(user,{},options)).promise;
  job=await Job.findById(job._id).lean();assert.equal(job.state,"failed");assert.match(job.error,/repeated an earlier history page/);assert.equal(job.checkpoint.messagePage,2);
  await assert.rejects(history.startConversationSync(user,{conversation:String(thread._id)},options),{statusCode:409});
  assert.deepEqual((await Job.findById(job._id).lean()).checkpoint,job.checkpoint,"current sync cannot replace an interrupted global checkpoint");
  repeated=false;pages.length=0;await(await history.startConversationSync(user,{resume:true},options)).promise;assert.equal(pages[0],2);assert.equal((await Job.findById(job._id)).state,"partially_completed");
  assert.equal(await Message.countDocuments(),7);
  const unresolvedHttp={get:async(url,{params})=>url.endsWith('/channels')?http.get(url,{params}):({data:{conversation_list:[{...row,id:'c'.repeat(24),contact_id:'unmatched-contact'}],page_number:params.page_number,page_size:2}})};
  await(await history.startConversationSync(user,{}, {...options,http:unresolvedHttp})).promise;
  job=await Job.findById(job._id).lean();assert.equal(job.state,'partially_completed');assert.equal(job.breakdown.unresolvedConversations,1);assert.equal(job.fetched,0);
  assert.equal(await Event.countDocuments({'historyIssue.reason':'unresolved_contact'}),1,"unresolved conversation must be retained before advancing");
  await Job.updateOne({_id:job._id},{$unset:{conversation:1,breakdown:1},$set:{state:'failed',checkpoint:{listPage:1,index:0,messagePage:2,current:row,single:true},skipped:47}});
  const legacy=await history.conversationSyncStatus(user);assert.equal(legacy.job.conversation,String(thread._id));
  pages.length=0;await(await history.startConversationSync(user,{conversation:String(thread._id),resume:true},options)).promise;
  job=await Job.findById(job._id).lean();assert.equal(pages[0],2);assert.equal(job.breakdown.legacySkipped,47);
});
