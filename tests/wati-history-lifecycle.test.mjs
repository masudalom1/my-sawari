import {test} from "node:test";
import assert from "node:assert/strict";
import {HISTORY_ACTIVE_STATES,HISTORY_RESUMABLE_STATES,historyLeaseFilter,historyCompletionState,historyJobInterrupted} from "../src/integrations/wati-history-job.js";
import {historyGet,fetchHistoryConversations,historyMessage} from "../src/integrations/wati-history.client.js";
import {watiLeads} from "../src/integrations/wati.adapter.js";

test("only unfinished jobs are active; retained issues produce a genuine partial terminal state",()=>{
 assert.deepEqual(HISTORY_ACTIVE_STATES,["queued","running","stopping"]);
 for(const state of ["completed","partially_completed","failed","cancelled","stopped"])assert.equal(HISTORY_ACTIVE_STATES.includes(state),false);
 assert.equal(HISTORY_RESUMABLE_STATES.includes("cancelled"),true);
 assert.equal(historyCompletionState({unsupported:62,systemEvents:1390,duplicates:100,unrelatedChannels:5}),"completed");
 for(const key of ["invalid","identityConflicts","unresolvedConversations","legacySkipped"])assert.equal(historyCompletionState({[key]:1}),"partially_completed");
});
test("message and checkpoint writes are fenced by both run identity and worker lease",()=>{
 const filter=historyLeaseFilter({_id:"job",runId:"run",leaseToken:"worker-two"});
 assert.deepEqual(filter,{_id:"job",runId:"run",leaseToken:"worker-two",state:{$in:["running","stopping"]}});
 assert.deepEqual(historyLeaseFilter({id:"legacy",runId:"old"}),{_id:"legacy",runId:"old",state:{$in:["running","stopping"]}});
});
test("cancellation propagates through the provider retry loop without another request or wait",async()=>{
 let requests=0,waits=0;const interruption=historyJobInterrupted();
 await assert.rejects(historyGet({baseUrl:"https://wati.invalid",token:"test-only"},"channels",{}, {get:async()=>{requests++;throw interruption;}},async()=>waits++),error=>error===interruption);
 assert.equal(requests,1);assert.equal(waits,0);
});
test("conversation page identity detects repeated listings independently of response order",async()=>{
 const config={baseUrl:"https://wati.invalid",token:"test-only",pageSize:2,channelId:"a".repeat(24)};
 const rows=[{id:"one"},{id:"two"}],http={get:async(_url,{params})=>({data:{conversation_list:params.page_number===1?rows:[...rows].reverse(),page_number:params.page_number,page_size:2}})};
 const first=await fetchHistoryConversations(config,1,http),second=await fetchHistoryConversations(config,2,http);
 assert.equal(first.more,true);assert.equal(first.fingerprint,second.fingerprint);
});
test("documented ownership controls direction; sender identity never substitutes for customer text",()=>{
 const at=String(Math.floor(Date.now()/1000)-120),base={id:"provider-test",event_type:"message",owner:false,type:"text",text:"Actual customer enquiry",operator_name:"Agent identity",timestamp:at};
 const incoming=historyMessage(base,"thread"),outgoing=historyMessage({...base,owner:true},"thread");
 assert.equal(incoming.direction,"incoming");assert.equal(incoming.text,"Actual customer enquiry");assert.equal(incoming.senderName,"Agent identity");assert.equal(outgoing.direction,"outgoing");
 assert.equal(historyMessage({...base,owner:"false"},"thread"),null,"uncertain ownership remains unresolved");
 const event=watiLeads({eventType:"message",id:"webhook-test",owner:false,waId:"919876543201",channelPhoneNumber:"919876500003",type:"text",text:"Actual customer enquiry",senderName:"Customer identity",timestamp:at},{provider:"wati",source:"wati",number:"+919876500003"}).events[0];
 assert.equal(event.message,"Actual customer enquiry");assert.equal(event.customerName,"Customer identity");
});
test("non-message history events retain their identity, text and provider time",()=>{
 const row=historyMessage({id:"system-test",event_type:"ticketUpdated",event_description:"Ticket updated",created:new Date(Date.now()-60000).toISOString()},"thread");
 assert.equal(row.type,"system");assert.equal(row.direction,"system");assert.equal(row.text,"Ticket updated");
});
