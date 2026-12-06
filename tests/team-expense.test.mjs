import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, createUserAndLogin, client } from "./helpers/harness.mjs";
let ctx, Expense, Wallet, Tx, User, Role, finance, reader, employee, other, staff, manager;
const TENANT = "Team Expense Test";
before(async () => {
  ctx = await startTestApp({ EXPENSE_ALLOW_SELF_APPROVE: "false", EXPENSE_ENC_KEY: "test-expense-bank-key" });
  ({ default: Expense, Wallet, WalletTransaction: Tx } = await import("../src/models/Expense.js"));
  ({ default: User } = await import("../src/models/user.model.js"));
  ({ default: Role } = await import("../src/models/rolePermission.model.js"));
  const login = async (role, businessName, permissions) => {
    const account = await createUserAndLogin(ctx.base, { role, businessName });
    const user = await User.findOne({ email: account.email });
    await ctx.mongoose.model("RbacAuditLog").create({ businessName, actor:user._id, action:"user.created", targetType:"user", targetUser:user._id, changes:{ role:{from:null,to:role} } });
    await Role.findOneAndUpdate({role,businessName},{ $set:{ permissions, updatedBy:user._id } },{upsert:true});
    return {api:client(ctx.base,account.token),user};
  };
  ({api:finance,user:manager}=await login("FINANCE_EXECUTIVE",TENANT,Object.fromEntries(["view","approve","reject","transfer","manageWallet"].map(action=>[`page.teamExpense.${action}`,true]))));
  ({api:reader}=await login("ACCOUNTS_MANAGER",TENANT,{"page.teamExpense.view":true}));
  ({api:employee,user:staff}=await login("FIELD_EXECUTIVE",TENANT,{"page.expense.view":true,"page.expense.create":true}));
  ({api:other}=await login("FINANCE_EXECUTIVE","Another Team",Object.fromEntries(["view","approve","reject","transfer","manageWallet"].map(action=>[`page.teamExpense.${action}`,true]))));
}, {timeout:120000});
after(async()=>{await ctx?.stop();});
let serial=0;
const expense=async(overrides={})=>Expense.create({refNo:`EXP-TEAM-${++serial}`,requestedBy:staff._id,requestedByName:staff.fullName,category:"miscellaneous",mainCategory:"others",amount:100,note:"Team test",permissionFrom:{name:"Finance approver"},source:"request",payTo:"self",payout:{method:"cash",holderName:staff.fullName},expenseAt:new Date("2026-12-04T18:30:00Z"),...overrides});
const move=(overrides={})=>({userId:String(staff._id),amount:100,method:"cash",confirmed:true,clientRequestId:`team-operation-${++serial}`,...overrides});

test("team filters use request submission dates, scoped choices and stable employee pages with complete totals",async()=>{
  const owners=[];
  for(const name of ["Filter Alpha","Filter Beta","Filter Gamma"]){
    const account=await createUserAndLogin(ctx.base,{role:"FIELD_EXECUTIVE",businessName:TENANT});
    const user=await User.findOneAndUpdate({email:account.email},{$set:{fullName:name}},{returnDocument:"after"});
    await ctx.mongoose.model("RbacAuditLog").create({businessName:TENANT,actor:manager._id,action:"user.created",targetType:"user",targetUser:user._id,changes:{}});
    owners.push(user);
  }
  const ids=[],vehicle=new ctx.mongoose.Types.ObjectId();
  const add=(owner,values={})=>{
    const _id=new ctx.mongoose.Types.ObjectId();ids.push(_id);
    return {_id,refNo:`EXP-FILTER-${++serial}`,requestedBy:owner._id,requestedByName:owner.fullName,category:"bumper_repair",mainCategory:"maintenance",amount:20,note:"Clutch [repair]",permissionFrom:{name:"Approved Person"},source:"request",payTo:"other",payee:{name:"Exact Garage",type:"garage"},payout:{method:"bank",holderName:"Exact Holder"},vehicle:{id:vehicle,name:"Filter Vehicle",number:"AS01MM1234"},status:"requested",createdAt:new Date("2032-03-01T06:00:00Z"),updatedAt:new Date(),expenseAt:new Date("2032-03-05T06:00:00Z"),...values};
  };
  const rows=[add(owners[0],{createdAt:new Date("2032-03-01T18:29:59.999Z"),expenseAt:new Date("2032-02-10T06:00:00Z")}),add(owners[0]),
    add(owners[1],{amount:50,createdAt:new Date("2032-02-29T18:30:00Z")}),add(owners[1],{amount:50}),add(owners[1],{amount:60,status:"approved",approvedAmount:50}),
    add(owners[2],{amount:1000}),add(owners[2],{createdAt:new Date("2032-02-29T18:29:59.999Z")}),add(owners[2],{createdAt:new Date("2032-03-01T18:30:00Z")})];
  await Expense.collection.insertMany(rows);
  const query="period=custom&from=2032-03-01&to=2032-03-01&paginationMode=groups";
  const get=async extra=>{const response=await finance("GET",`/expenses/team?${query}&${extra||""}`);assert.equal(response.status,200,JSON.stringify(response.json));return response.json;};
  try{
    const result=await get("limit=1");
    assert.equal(result.pagination.totalMembers,3);assert.equal(result.pagination.total,6);assert.equal(result.pagination.totalPages,3);
    assert.equal(result.members[0].member.id,owners[1].id);assert.equal(result.members[0].totals.pending.count,2);assert.equal(result.members[0].totals.requested.amount,160);
    assert.equal((await get("limit=1&page=2")).members[0].member.id,owners[0].id);
    assert.equal((await get("limit=1&page=3")).members[0].member.id,owners[2].id);
    const approved=await get("status=approved");assert.equal(approved.pagination.total,1);assert.equal(approved.pagination.totalMembers,1);assert.equal(approved.members[0].totals.requested.count,3);assert.equal(approved.summary.requested.count,6);
    for(const search of ["Exact Holder","Exact Garage","Approved Person","Filter Vehicle","AS01 MM1234","Filter   Beta","Clutch [repair]","Maintenance","Bumper Repair",rows[0].refNo]){
      const found=await get(`search=${encodeURIComponent(search)}`);assert.ok(found.pagination.total>0,search);assert.equal(found.summary.requested.count,6,search);
    }
    assert.equal((await get("search=%2E%2A")).pagination.total,0,"regex metacharacters stay literal");
    assert.equal((await get(`memberId=${owners[0].id}`)).pagination.total,2);
    assert.equal((await get("method=bank&permissionFrom=Approved%20Person&minAmount=45&maxAmount=55")).pagination.total,2);
    assert.equal((await get(`vehicleId=${vehicle}&mainCategory=maintenance&category=bumper_repair&source=request`)).pagination.total,6);
    assert.equal((await get("spentFrom=2032-02-10&spentTo=2032-02-10")).pagination.total,1,"request date and expense date remain separate");
    const meta=(await finance("GET","/expenses/team/meta")).json.data.filterOptions;
    assert.ok(meta.staff.some(user=>user.id===owners[0].id));assert.ok(meta.vehicles.some(row=>row.id===String(vehicle)));assert.ok(meta.permissionFrom.includes("Approved Person"));
    const foreignMeta=(await other("GET","/expenses/team/meta")).json.data.filterOptions;assert.ok(!foreignMeta.staff.some(user=>user.id===owners[0].id));assert.ok(!foreignMeta.vehicles.some(row=>row.id===String(vehicle)));
    const foreign=(await other("GET",`/expenses/team?${query}`)).json;assert.equal(foreign.pagination.total,0);
    const list=JSON.stringify(result);assert.ok(!list.includes("Exact Holder"));assert.ok(!list.includes("accountEnc"));assert.equal(result.members[0].items[0].payout.method,"bank");
    for(const extra of ["from=2032-02-31","minAmount=100&maxAmount=10","method=unknown","memberPages=%7B%22bad%22%3A2%7D","vehicleId=bad","spentFrom=2032-02-31"]){
      const params=new URLSearchParams(query);for(const [key,value] of new URLSearchParams(extra))params.set(key,value);
      assert.equal((await finance("GET",`/expenses/team?${params}`)).status,400,extra);
    }
  }finally{await Expense.collection.deleteMany({_id:{$in:ids}});await User.deleteMany({_id:{$in:owners.map(owner=>owner._id)}});}
});

test("registered collections and finance permissions are separate from personal expense and tracking",async()=>{
  const category=(await import("../src/models/ExpenseCategory.js")).default;
  assert.deepEqual([Expense,category,ctx.mongoose.model("ExpenseCounter"),Wallet,Tx,User].map(model=>model.collection.name),["expenses","expensecategories","expensecounters","wallets","wallettransactions","users"]);
  for(const path of ["/expenses/team","/expenses/team/meta","/expenses/wallet/team"]){
    assert.equal((await finance("GET",path)).status,200,path);
    assert.equal((await employee("GET",path)).status,403,path);
    assert.equal((await client(ctx.base)("GET",path)).status,401,path);
  }
  assert.equal((await finance("GET","/expenses/meta")).status,200,"Team-only clients can reuse the supplied metadata route");
  const cap=(await finance("GET","/expenses/team/meta")).json.data;
  assert.equal(cap.transactions.available,true);assert.equal(cap.allowSelf,false);
  assert.equal((await reader("POST","/expenses/wallet/topup",move())).status,403);
  assert.equal((await finance("POST","/expenses",{})).status,403,"team permissions do not grant personal expense creation");
});
test("team search filters rows before pagination while period summaries and employee totals retain hidden matches",async()=>{
  await expense({payout:{method:"cash",holderName:"Unique Holder"}});
  for(let i=0;i<23;i++)await expense({note:"Team pagination"});
  const search=await finance("GET","/expenses/team?search=Unique%20Holder&limit=1");
  assert.equal(search.status,200,JSON.stringify(search.json));assert.equal(search.json.pagination.total,1);
  assert.equal(search.json.summary.requested.count,24);
  assert.equal(search.json.members[0].totals.requested.count,24);
  assert.equal(search.json.counts.all,1,"website status counts match search, independently of the period summary");
  assert.deepEqual(search.json.members[0].items[0].payout,{method:"cash",qrUri:null},"list exposes the method, without payout identifiers or holder details");
  const list=(await finance("GET","/expenses/team?fromDate=2026-12-05&toDate=2026-12-05&limit=1&page=2")).json;
  assert.equal(list.pagination.total,24);assert.equal(list.members[0].items.length,1);assert.equal(list.members[0].totals.requested.count,24);
  assert.equal((await finance("GET","/expenses/team?company=evil")).status,400);
  assert.equal((await other("GET","/expenses/team")).json.pagination.total,0);
  assert.equal((await finance("GET","/expenses/team/meta")).json.data.pendingApprovalCount,24,"tab badge counts all authorized pending requests before pagination or filters");
  assert.equal((await other("GET","/expenses/team/meta")).json.data.pendingApprovalCount,0,"tab badge never includes another company's requests");
});

test("period summaries aggregate more than 2000 authorized requests and preserve recipient, status and search semantics",async()=>{
  const at=new Date(),ids=[];
  const base={requestedBy:staff._id,requestedByName:staff.fullName,category:"miscellaneous",mainCategory:"others",note:"Bulk dashboard fixture",source:"request",payTo:"self",createdAt:at,updatedAt:at,expenseAt:new Date("2030-01-01T06:00:00Z")};
  const make=(values,index)=>{const _id=new ctx.mongoose.Types.ObjectId();ids.push(_id);return {...base,_id,refNo:`EXP-BULK-${index}`,...values};};
  const rows=Array.from({length:2001},(_,index)=>make({amount:1,status:"requested"},index));
  rows.push(make({amount:100,status:"approved",approvedAmount:70},"APPROVED"),make({amount:200,status:"transferred",approvedAmount:180,transferredAmount:180,source:"wallet",payTo:"other"},"WALLET"),make({amount:300,status:"transferred",approvedAmount:300,transferredAmount:300,source:"cash",payTo:"other"},"CASH"),make({amount:50,status:"rejected",payTo:"other"},"REJECTED"));
  await Expense.collection.insertMany(rows);
  const period="fromDate=2030-01-01&toDate=2030-01-01";
  try{
    const result=await finance("GET",`/expenses/team?${period}&limit=20&page=100`);
    assert.equal(result.status,200,JSON.stringify(result.json));
    const {summary,pagination,members}=result.json;
    assert.equal(pagination.total,2005);assert.equal(pagination.totalPages,101);assert.equal(members[0].items.length,20);assert.equal(members[0].totals.requested.count,2005);
    assert.deepEqual(summary.requested,{amount:2651,count:2005});assert.deepEqual(summary.approved,{amount:550,count:3});assert.deepEqual(summary.transferred,{amount:480,count:2});
    assert.deepEqual(summary.pending,{amount:2001,count:2001});assert.deepEqual(summary.toTransfer,{amount:70,count:1});assert.deepEqual(summary.rejected,{amount:50,count:1});assert.equal(summary.cut,50);
    const grouped=(await finance("GET",`/expenses/team?${period}&paginationMode=groups&limit=20`)).json;
    assert.equal(grouped.pagination.total,2005);assert.equal(grouped.pagination.totalMembers,1);assert.equal(grouped.members[0].items.length,10);assert.equal(grouped.members[0].pagination.total,2005);assert.equal(grouped.members[0].totals.requested.count,2005);
    const nested=(await finance("GET",`/expenses/team?${period}&paginationMode=groups&memberPages=${encodeURIComponent(JSON.stringify({[staff.id]:2}))}`)).json;
    assert.equal(nested.members[0].pagination.page,2);assert.equal(nested.members[0].items.length,10);assert.ok(nested.members[0].items.every(row=>!grouped.members[0].items.some(first=>first._id===row._id)));assert.deepEqual(nested.summary,summary);
    const last=(await finance("GET",`/expenses/team?${period}&paginationMode=groups&memberPages=${encodeURIComponent(JSON.stringify({[staff.id]:999}))}`)).json.members[0];
    assert.equal(last.pagination.page,201);assert.equal(last.items.length,5,"a group page is clamped if requests disappeared since it was opened");
    const searched=(await finance("GET",`/expenses/team?${period}&search=EXP-BULK-APPROVED&status=approved&limit=1`)).json;
    assert.equal(searched.pagination.total,1);assert.equal(searched.members[0].items.length,1);assert.deepEqual(searched.summary,summary);assert.equal(searched.members[0].totals.requested.count,2005);assert.equal(searched.counts.approved,1);
    const none=(await finance("GET",`/expenses/team?${period}&search=EXP-BULK-APPROVED&status=requested`)).json;
    assert.equal(none.pagination.total,0);assert.equal(none.members.length,0);assert.deepEqual(none.summary,summary);
    const others=(await finance("GET",`/expenses/team?${period}&payTo=other`)).json;
    assert.deepEqual(others.summary.requested,{amount:550,count:3});assert.equal(others.summary.transferred.amount,480);
    const toStaff=(await finance("GET",`/expenses/team?${period}&payTo=self`)).json;
    assert.deepEqual(toStaff.summary.requested,{amount:2101,count:2002});
    assert.equal((await other("GET",`/expenses/team?${period}`)).json.summary.requested.count,0);
  }finally{await Expense.collection.deleteMany({_id:{$in:ids}});}
});
test("full/partial approvals and transfer use recorded approved amounts and forbid self or cross-company writes",async()=>{
  const doc=await expense();
  assert.equal((await other("PATCH",`/expenses/${doc.id}/approve`,{})).status,404);
  assert.equal((await reader("PATCH",`/expenses/${doc.id}/approve`,{})).status,403);
  assert.equal((await finance("PATCH",`/expenses/${doc.id}/approve`,{approvedAmount:120})).status,400);
  assert.equal((await finance("PATCH",`/expenses/${doc.id}/approve`,{approvedAmount:80})).status,400);
  for(const approvedAmount of [0,-1,100.001])assert.equal((await finance("PATCH",`/expenses/${doc.id}/approve`,{approvedAmount,note:"Bill verified"})).status,400);
  assert.equal((await finance("PATCH",`/expenses/${doc.id}/approve`,{approvedAmount:80,note:"x".repeat(201)})).status,400);
  const walletCount=await Wallet.countDocuments({user:staff._id}),ledgerCount=await Tx.countDocuments({user:staff._id});
  const approved=await finance("PATCH",`/expenses/${doc.id}/approve`,{approvedAmount:80,note:"Bill verified",approvedBy:{user:staff.id,name:"Forged approver"},source:"wallet"});
  assert.equal(approved.status,200,JSON.stringify(approved.json));assert.equal(approved.json.data.status,"approved");
  const saved=await Expense.findById(doc.id);assert.equal(String(saved.approvedBy.user),manager.id);assert.notEqual(saved.approvedBy.name,"Forged approver");assert.equal(saved.source,"request");assert.equal(saved.transferredAmount??null,null);
  assert.equal(await Wallet.countDocuments({user:staff._id}),walletCount);assert.equal(await Tx.countDocuments({user:staff._id}),ledgerCount,"normal approval does not settle or transfer funds");
  assert.equal((await finance("PATCH",`/expenses/${doc.id}/transfer`,{method:"cash",confirmed:false})).status,400);
  const paid=await finance("PATCH",`/expenses/${doc.id}/transfer`,{method:"upi",ref:"UPI-12345",confirmed:true});
  assert.equal(paid.status,200);assert.equal(paid.json.data.transferredAmount,80);
  assert.equal((await finance("PATCH",`/expenses/${doc.id}/transfer`,{method:"cash",confirmed:true})).status,409);
  const own=await expense({requestedBy:manager._id});
  assert.equal((await finance("PATCH",`/expenses/${own.id}/approve`,{})).status,403);
  const full=await expense({amount:20});
  const fullApproval=await finance("PATCH",`/expenses/${full.id}/approve`,{});
  assert.equal(fullApproval.status,200);assert.equal(fullApproval.json.data.approvedAmount,20);
});
test("wallet operations are atomic, idempotent under concurrency and reject mismatched operation reuse",async()=>{
  const body=move({amount:500});
  const results=await Promise.all(Array.from({length:4},()=>finance("POST","/expenses/wallet/topup",body)));
  assert.ok(results.every(result=>[200,201].includes(result.status)),JSON.stringify(results.map(r=>r.json)));
  assert.equal(await Tx.countDocuments({clientRequestId:body.clientRequestId}),1);
  assert.equal((await Wallet.findOne({user:staff._id})).balance,500);
  assert.equal((await finance("POST","/expenses/wallet/topup",{...body,amount:501})).status,409);
  assert.equal((await other("POST","/expenses/wallet/topup",move())).status,404);
  assert.equal((await finance("POST","/expenses/wallet/deduct",move({amount:501,note:"Return excess"}))).status,409);
  const take=await finance("POST","/expenses/wallet/deduct",move({amount:50,note:"Returned unused cash"}));
  assert.equal(take.status,201);assert.equal(take.json.data.wallet.balance,450);
  const op=await finance("GET",`/expenses/wallet/operations/${body.clientRequestId}?userId=${staff.id}`);
  assert.equal(op.status,200);assert.equal(op.json.found,true);
  const history=await finance("GET",`/expenses/wallet/users/${staff.id}/transactions?limit=1`);
  assert.equal(history.status,200);assert.equal(history.json.hasMore,true);
  const cursor=history.json.nextCursor;
  const older=await finance("GET",`/expenses/wallet/users/${staff.id}/transactions?limit=1&before=${encodeURIComponent(cursor.before)}&beforeId=${cursor.beforeId}`);
  assert.notEqual(older.json.data[0].id,history.json.data[0].id);
  assert.equal((await other("GET",`/expenses/wallet/users/${staff.id}/transactions`)).status,404);
});

test("rejection validates reasons and restores only prepaid funds exactly once",async()=>{
  const doc=await expense();
  const cashBefore=(await User.collection.findOne({_id:staff._id})).collectionStats?.cash?.amount??0;
  const walletBefore=await Wallet.findOne({user:staff._id}),entriesBefore=await Tx.countDocuments({user:staff._id});
  for(const reason of [undefined,'',' a ','x'.repeat(201)])assert.equal((await finance('PATCH',`/expenses/${doc.id}/reject`,{reason})).status,400);
  const rejected=await finance('PATCH',`/expenses/${doc.id}/reject`,{reason:'  Duplicate request  ',rejectedBy:{user:staff.id,name:'Forged actor'}});
  assert.equal(rejected.status,200);assert.equal(rejected.json.data.status,'rejected');assert.equal(rejected.json.data.rejectReason,'Duplicate request');
  const saved=await Expense.findById(doc.id);assert.equal(String(saved.rejectedBy.user),manager.id);assert.ok(saved.rejectedAt instanceof Date);assert.equal(saved.transferredAmount??null,null);
  assert.equal((await Wallet.findOne({user:staff._id}))?.balance??null,walletBefore?.balance??null);assert.equal(await Tx.countDocuments({user:staff._id}),entriesBefore);assert.equal((await User.collection.findOne({_id:staff._id})).collectionStats?.cash?.amount??0,cashBefore);
  assert.equal((await finance('PATCH',`/expenses/${doc.id}/reject`,{reason:'Duplicate request'})).status,409);
  for(const source of ['wallet','cash']){
    const prepaid=await expense({source,amount:45.67,payTo:'other',payee:{type:'other',name:'Shop'},payout:undefined});
    const before=source==='wallet'?(await Wallet.findOne({user:staff._id})).balance:((await User.collection.findOne({_id:staff._id})).collectionStats?.cash?.amount??0);
    const results=await Promise.all([1,2].map(()=>finance('PATCH',`/expenses/${prepaid.id}/reject`,{reason:'Wrong payment details'})));
    assert.deepEqual(results.map(result=>result.status).sort(),[200,409]);
    const after=source==='wallet'?(await Wallet.findOne({user:staff._id})).balance:(await User.collection.findOne({_id:staff._id})).collectionStats.cash.amount;
    assert.ok(Math.abs(after-before-45.67)<.000001);
    assert.equal(await Tx.countDocuments({'expense.id':prepaid._id,type:'refund'}),source==='wallet'?1:0);
    assert.equal((await finance('PATCH',`/expenses/${prepaid.id}/transfer`,{method:'cash',confirmed:true})).status,409);
  }
});

test("transfer requires real confirmation and references, records server actor/time and uses the approved amount only once",async()=>{
  for(const method of ['upi','bank','cash']){
    const doc=await expense({status:'approved',approvedAmount:80.25});
    for(const payload of [{method,confirmed:false},{method,confirmed:'true'},{method:'wallet',confirmed:true},{method,confirmed:true,ref:'x'.repeat(61)},{method,confirmed:true,note:'x'.repeat(201)},...(method==='cash'?[]:[{method,confirmed:true,ref:' abc '}])])assert.equal((await finance('PATCH',`/expenses/${doc.id}/transfer`,payload)).status,400);
    const before=new Date();
    const body={method,ref:method==='cash'?'':'REAL-UTR-1234',note:'Verified recipient',confirmed:true,transferredAmount:999,approvedAmount:999,transferredBy:{user:staff.id,name:'Forged'},transferredAt:'2000-01-01T00:00:00Z'};
    const results=await Promise.all([1,2].map(()=>finance('PATCH',`/expenses/${doc.id}/transfer`,body)));
    assert.deepEqual(results.map(result=>result.status).sort(),[200,409]);
    const saved=await Expense.findById(doc.id);assert.equal(saved.status,'transferred');assert.equal(saved.approvedAmount,80.25);assert.equal(saved.transferredAmount,80.25);assert.equal(saved.transferMethod,method);assert.equal(saved.transferRef,body.ref);assert.equal(saved.transferNote,body.note);assert.equal(String(saved.transferredBy.user),manager.id);assert.ok(saved.transferredAt>=before);
    assert.equal((await finance('PATCH',`/expenses/${doc.id}/reject`,{reason:'Already paid'})).status,409);
  }
  for(const source of ['wallet','cash']){
    const prepaid=await expense({source,status:'approved',approvedAmount:80,payTo:'other',payee:{type:'other',name:'Shop'},payout:undefined});
    assert.equal((await finance('PATCH',`/expenses/${prepaid.id}/transfer`,{method:'cash',confirmed:true})).status,409);
  }
});
test("prepaid partial approval and rejection refund exactly once in the same transaction",async()=>{
  const wallet=await expense({source:"wallet",amount:100,payTo:"other",payee:{type:"other",name:"Garage"},payout:undefined});
  const before=(await Wallet.findOne({user:staff._id})).balance;
  const actions=await Promise.all([
    finance("PATCH",`/expenses/${wallet.id}/approve`,{approvedAmount:60,note:"Invoice lower"}),
    finance("PATCH",`/expenses/${wallet.id}/reject`,{reason:"Incorrect invoice"}),
  ]);
  assert.deepEqual(actions.map(result=>result.status).sort(),[200,409]);
  const saved=await Expense.findById(wallet._id);
  const refund=saved.status==="transferred"?40:100;
  assert.equal((await Wallet.findOne({user:staff._id})).balance,before+refund);
  assert.equal(await Tx.countDocuments({"expense.id":wallet._id,type:"refund"}),1);
  await User.collection.updateOne({_id:staff._id},{$set:{"collectionStats.cash.amount":20}});
  const cash=await expense({source:"cash",amount:100,payTo:"other",payee:{type:"other",name:"Shop"},payout:undefined});
  assert.equal((await finance("PATCH",`/expenses/${cash.id}/approve`,{approvedAmount:70,note:"Correct bill"})).status,200);
  assert.equal((await User.collection.findOne({_id:staff._id})).collectionStats.cash.amount,50);
  for(const source of ["wallet","cash"]){
    const full=await expense({source,amount:15.55,payTo:"other",payee:{type:"other",name:"Shop"},payout:undefined});
    const previousBalance=source==="wallet"?(await Wallet.findOne({user:staff._id})).balance:(await User.collection.findOne({_id:staff._id})).collectionStats.cash.amount;
    const previousEntries=await Tx.countDocuments({user:staff._id});
    const settled=await finance("PATCH",`/expenses/${full.id}/approve`,{approvedAmount:15.55,note:""});
    assert.equal(settled.status,200);assert.equal(settled.json.data.status,"transferred");assert.equal(settled.json.data.approvedAmount,15.55);assert.equal(settled.json.data.transferredAmount,15.55);
    const afterBalance=source==="wallet"?(await Wallet.findOne({user:staff._id})).balance:(await User.collection.findOne({_id:staff._id})).collectionStats.cash.amount;
    assert.equal(afterBalance,previousBalance,"full prepaid approval never deducts funds a second time");assert.equal(await Tx.countDocuments({user:staff._id}),previousEntries);
  }
  const longReason=await expense({source:"wallet",payTo:"other",payee:{type:"other",name:"Shop"},payout:undefined});
  assert.equal((await finance("PATCH",`/expenses/${longReason.id}/reject`,{reason:"r".repeat(200)})).status,200);
  assert.equal((await Tx.findOne({"expense.id":longReason._id,type:"refund"})).note.length,200);
});
test("ledger failure rolls back wallet, counter and expense status; missing transaction support refuses writes",async()=>{
  const doc=await expense({source:"wallet",payTo:"other",payee:{type:"other",name:"Garage"},payout:undefined});
  const before=(await Wallet.findOne({user:staff._id})).balance;
  const counterBefore=(await ctx.mongoose.model("ExpenseCounter").findById("wallet")).seq;
  const original=Tx.prototype.save;
  Tx.prototype.save=async function(options){await original.call(this,options);throw new Error("Injected ledger failure after insertion");};
  try{
    assert.equal((await finance("PATCH",`/expenses/${doc.id}/reject`,{reason:"Wrong bill"})).status,500);
    assert.equal((await finance("POST","/expenses/wallet/topup",move())).status,500);
  }finally{Tx.prototype.save=original;}
  assert.equal((await Expense.findById(doc._id)).status,"requested");
  assert.equal((await Wallet.findOne({user:staff._id})).balance,before);
  assert.equal((await ctx.mongoose.model("ExpenseCounter").findById("wallet")).seq,counterBefore);
  assert.equal(await Tx.countDocuments({"expense.id":doc._id,type:"refund"}),0);
  const originalAdmin=ctx.mongoose.connection.db.admin;
  ctx.mongoose.connection.db.admin=()=>({command:async()=>({maxWireVersion:10,logicalSessionTimeoutMinutes:30})});
  try{
    assert.equal((await finance("GET","/expenses/team/meta")).json.data.transactions.available,false);
    assert.equal((await finance("POST","/expenses/wallet/topup",move())).status,503);
  }finally{ctx.mongoose.connection.db.admin=originalAdmin;}
  assert.equal((await Wallet.findOne({user:staff._id})).balance,before);
});
test("explicit RBAC gates every finance capability regardless of legacy role-check environment flags",async()=>{
  const doc=await expense();
  const previous=[process.env.EXPENSE_ROLE_CHECK,process.env.EXPENSE_FINANCE_ROLES];
  process.env.EXPENSE_ROLE_CHECK="false";process.env.EXPENSE_FINANCE_ROLES="admin,finance,account,manager";
  try{
    for(const action of ["approve","reject","transfer"])assert.equal((await reader("PATCH",`/expenses/${doc.id}/${action}`,{})).status,403,action);
    for(const action of ["topup","deduct"])assert.equal((await reader("POST",`/expenses/wallet/${action}`,move({note:"Security test"}))).status,403,action);
    const namedAdmin=await createUserAndLogin(ctx.base,{role:"ADMIN",businessName:TENANT});
    const api=client(ctx.base,namedAdmin.token);
    assert.equal((await api("GET","/expenses/team")).status,403,"an admin-like role name is not an RBAC grant");
    assert.equal((await api("GET","/expenses/wallet/team")).status,403);
    assert.equal((await reader("GET","/expenses/wallet/team")).status,200,"staff wallet viewing maps to the existing Team Expense view permission");
    assert.equal((await Expense.findById(doc.id)).status,"requested");
  }finally{
    for(const [index,key] of ["EXPENSE_ROLE_CHECK","EXPENSE_FINANCE_ROLES"].entries())if(previous[index]===undefined)delete process.env[key];else process.env[key]=previous[index];
  }
});

test("production refuses self approval, rejection, payment and wallet changes even when the test flag is set",async()=>{
  const savedNode=process.env.NODE_ENV,savedSelf=process.env.EXPENSE_ALLOW_SELF_APPROVE;
  const requested=await expense({requestedBy:manager._id});
  const approved=await expense({requestedBy:manager._id,status:"approved",approvedAmount:100});
  process.env.NODE_ENV="production";process.env.EXPENSE_ALLOW_SELF_APPROVE="true";
  try{
    assert.equal((await finance("GET","/expenses/team/meta")).json.data.allowSelf,false);
    assert.equal((await finance("PATCH",`/expenses/${requested.id}/approve`,{})).status,403);
    assert.equal((await finance("PATCH",`/expenses/${requested.id}/reject`,{reason:"Test own"})).status,403);
    assert.equal((await finance("PATCH",`/expenses/${approved.id}/transfer`,{method:"cash",confirmed:true})).status,403);
    for(const action of ["topup","deduct"])assert.equal((await finance("POST",`/expenses/wallet/${action}`,move({userId:manager.id,note:"Test own"}))).status,403);
    delete process.env.NODE_ENV;
    assert.equal((await finance("GET","/expenses/team/meta")).json.data.allowSelf,false,"an unset deployment mode must not enable a testing bypass");
    process.env.NODE_ENV="test";
    assert.equal((await finance("PATCH",`/expenses/${requested.id}/approve`,{})).status,200,"an explicit isolated test environment retains the existing opt-in");
  }finally{process.env.NODE_ENV=savedNode;process.env.EXPENSE_ALLOW_SELF_APPROVE=savedSelf;}
});

test("unverifiable and moved historical ownership cannot be inferred from current staff company",async()=>{
  const account=await createUserAndLogin(ctx.base,{role:"FIELD_EXECUTIVE",businessName:TENANT});
  const legacy=await User.findOne({email:account.email});
  const record=await expense({requestedBy:legacy._id,refNo:`EXP-UNVERIFIED-${++serial}`});
  await Wallet.create({user:legacy._id,userName:legacy.fullName,balance:200});
  assert.equal((await finance("GET","/expenses/team?search="+record.refNo)).json.pagination.total,0);
  assert.equal((await finance("GET",`/expenses/team/${record.id}`)).status,404);
  for(const action of ["approve","reject","transfer"])assert.equal((await finance("PATCH",`/expenses/${record.id}/${action}`,{reason:"Not authorized",method:"cash",confirmed:true})).status,404);
  assert.equal((await finance("GET","/expenses/wallet/team?search="+encodeURIComponent(legacy.fullName))).json.pagination.total,0);
  assert.equal((await finance("GET",`/expenses/wallet/users/${legacy.id}/transactions`)).status,404);
  for(const action of ["topup","deduct"])assert.equal((await finance("POST",`/expenses/wallet/${action}`,move({userId:legacy.id,note:"Ownership test"}))).status,404);
  await ctx.mongoose.model("RbacAuditLog").create({businessName:"Former Company",actor:manager._id,action:"user.created",targetType:"user",targetUser:legacy._id,changes:{}});
  assert.equal((await finance("GET",`/expenses/team/${record.id}`)).status,404,"a former company's creation audit must not grant the new company access");
  const dated=await expense({createdAt:new Date("2000-01-01"),refNo:`EXP-PREDATES-${++serial}`});
  assert.equal((await finance("GET",`/expenses/team/${dated.id}`)).status,404,"record timestamps must be corroborated by the employee ownership history");
  const audited=await createUserAndLogin(ctx.base,{role:"FIELD_EXECUTIVE",businessName:TENANT});
  const owner=await User.findOne({email:audited.email});
  await ctx.mongoose.model("RbacAuditLog").create({businessName:TENANT,actor:manager._id,action:"user.created",targetType:"user",targetUser:owner._id,changes:{}});
  await Wallet.create({user:owner._id,userName:owner.fullName,balance:200,createdAt:new Date("2000-01-01")});
  assert.equal((await finance("GET",`/expenses/wallet/users/${owner.id}/transactions`)).status,404,"a newer staff audit cannot assign an older wallet to a company");
  assert.equal((await finance("POST","/expenses/wallet/topup",move({userId:owner.id}))).status,404);
  assert.match((await finance("GET","/expenses/team/meta")).json.data.ownershipWarning,/without verifiable/);
});

test("receipts and payout QR files are authorized per expense and delivered privately without exposing storage URLs",async()=>{
  const {default:axios}=await import("axios");
  const original=axios.get,calls=[];
  const bytes=Buffer.from([255,216,255,224,0,16]);
  axios.get=async(url,config)=>{calls.push({url,config});return {data:bytes,headers:{"content-type":"image/jpeg"}};};
  const doc=await expense({payout:{method:"upi_qr",holderName:"Test Holder",qrUrl:`https://res.cloudinary.com/test-cloud/image/authenticated/v123/my-sawari/expenses/${staff.id}/qr.jpg`},receipt:{url:`https://res.cloudinary.com/test-cloud/image/authenticated/v123/my-sawari/expenses/${staff.id}/receipt.jpg`}});
  try{
    const full=(await finance("GET",`/expenses/team/${doc.id}`)).json.data;
    assert.equal(full.receipt.url,`/expenses/${doc.id}/attachments/receipt`);assert.equal(full.payout.qrUri,`/expenses/${doc.id}/attachments/qr`);
    assert.equal(JSON.stringify(full).includes("res.cloudinary.com"),false);
    assert.equal((await reader("GET",`/expenses/team/${doc.id}`)).json.data.payout.qrUri,null);
    assert.equal((await other("GET",`/expenses/${doc.id}/attachments/receipt`)).status,404);
    assert.equal((await reader("GET",`/expenses/${doc.id}/attachments/qr`)).status,403);
    assert.equal((await client(ctx.base)("GET",`/expenses/${doc.id}/attachments/receipt`)).status,401);
    assert.equal(calls.length,0,"authorization must run before any provider request");
    const receipt=await reader("GET",`/expenses/${doc.id}/attachments/receipt`);
    assert.equal(receipt.status,200);assert.equal(receipt.headers.get("cache-control"),"private, no-store");assert.equal(receipt.headers.get("x-content-type-options"),"nosniff");
    assert.equal((await finance("GET",`/expenses/${doc.id}/attachments/qr`)).status,200);
    assert.equal(calls[0].config.maxRedirects,0);assert.match(calls[0].url,/\/image\/authenticated\/s--/);
    await Expense.updateOne({_id:doc._id},{$set:{"receipt.url":"https://127.0.0.1/private.jpg"}});
    const before=calls.length;
    assert.equal((await finance("GET",`/expenses/${doc.id}/attachments/receipt`)).status,422);assert.equal(calls.length,before,"legacy references cannot become an SSRF fetch");
    const decision=await finance("PATCH",`/expenses/${doc.id}/approve`,{});
    assert.equal(decision.status,200);assert.equal(decision.json.data.payout.qrUri,null);assert.equal(JSON.stringify(decision.json).includes("res.cloudinary.com"),false);
  }finally{axios.get=original;}
});

test("wallet directory separates current funds from IST period totals and safely exposes historical balances",async()=>{
  const now=new Date('2026-12-01T00:00:00Z'),createdAt=new Date('2026-11-30T00:00:00Z');
  const make=(name,status='ACTIVE',extra={})=>({_id:new ctx.mongoose.Types.ObjectId(),fullName:`Wallet Phase8 ${name}`,mobileNumber:`967${String(++serial).padStart(7,'0')}`,email:`phase8-${serial}@test.dev`,password:'fixture-only',role:'FIELD_EXECUTIVE',businessName:TENANT,accountStatus:status,createdAt,...extra});
  const users=[make('Alpha'),make('Beta','BLOCKED'),make('Gamma','SUSPENDED',{role:'DRIVER_COORDINATOR'}),make('Delta','DELETED'),make('Epsilon','ACTIVE',{deletedAt:now}),make('Zeta','DELETED')];
  const former=new ctx.mongoose.Types.ObjectId(),unverified=new ctx.mongoose.Types.ObjectId(),moved=new ctx.mongoose.Types.ObjectId();
  const ids=[...users.map(user=>user._id),former,unverified,moved];
  const audits=ctx.mongoose.model('RbacAuditLog');
  try{
    await User.collection.insertMany(users);
    await audits.collection.insertMany([...users.map(user=>user._id),former,moved].map(targetUser=>({businessName:TENANT,actor:manager._id,action:'user.created',targetType:'user',targetUser,createdAt:now,changes:{}})));
    await audits.collection.insertOne({businessName:'Another Team',actor:manager._id,action:'user.updated',targetType:'user',targetUser:moved,createdAt:now,changes:{businessName:{from:TENANT,to:'Another Team'}}});
    const wallet=(user,balance,userName)=>({user,balance,userName,credited:9999,spent:9999,refunded:9999,lastTxAt:new Date('2026-12-02T00:00:00Z'),createdAt:now});
    await Wallet.collection.insertMany([wallet(users[0]._id,870,users[0].fullName),wallet(users[2]._id,33.33,users[2].fullName),wallet(users[3]._id,44.44,users[3].fullName),wallet(users[4]._id,55.55,users[4].fullName),wallet(former,66.66,'Wallet Phase8 Former'),wallet(unverified,99,'Wallet Phase8 Unverified'),wallet(moved,98,'Wallet Phase8 Moved')]);
    await Tx.collection.insertMany([
      ['topup',111,'2026-12-04T18:29:59Z'],['topup',500,'2026-12-04T18:30:00Z'],['expense',200,'2026-12-05T12:00:00Z'],['refund',50,'2026-12-05T18:29:59Z'],['deduct',30,'2026-12-05T13:00:00Z'],['topup',222,'2026-12-05T18:30:00Z'],
    ].map(([type,amount,at],index)=>({user:users[0]._id,userName:users[0].fullName,type,amount,refNo:`WAL-PHASE8-${index}`,createdAt:new Date(at)})));
    const url='/expenses/wallet/team?search=Wallet%20Phase8&fromDate=2026-12-05&toDate=2026-12-05';
    const page=(await finance('GET',url+'&limit=1')).json;
    assert.equal(page.members.length,1);assert.equal(page.pagination.total,6);assert.equal(page.summary.members,6);
    assert.deepEqual(page.summary,{members:6,balance:1069.98,credited:500,spent:150,deducted:30});
    assert.equal(page.members[0].lastTxAt,'2026-12-05T18:30:00.000Z','last activity remains all-time and uses the ledger when the wallet timestamp is stale');
    const all=(await finance('GET',url+'&limit=100')).json;
    assert.equal(all.members.find(row=>row.user.id===String(users[1]._id)).hasWallet,false);
    assert.equal(all.members[0].user.phone,users[0].mobileNumber);assert.ok(all.filterOptions.roles.includes('DRIVER_COORDINATOR'));assert.ok(all.filterOptions.roles.includes('FIELD_EXECUTIVE'),'choices cover the complete authorized directory, independently of search');
    for(const user of users.slice(1,5))assert.equal(all.members.find(row=>row.user.id===String(user._id)).user.canTopUp,false);
    const old=all.members.find(row=>row.user.id===String(former));assert.equal(old.user.canTopUp,false);assert.equal(old.user.canDeduct,false);assert.equal(old.user.role,null);assert.equal(old.balance,66.66);
    assert.equal((await finance('GET',`/expenses/wallet/users/${former}/transactions`)).status,200);
    for(const operation of ['topup','deduct'])assert.equal((await finance('POST',`/expenses/wallet/${operation}`,move({userId:String(former),note:'Historical recovery'}))).status,404);
    for(const user of users.slice(1,5))assert.equal((await finance('POST','/expenses/wallet/topup',move({userId:String(user._id)}))).status,409);
    assert.equal((await other('GET',url)).json.pagination.total,0);
    for(const [query,count] of [['balance=positive',5],['balance=zero',1],['minBalance=50&maxBalance=100',2],['role=DRIVER_COORDINATOR',1],['accountStatus=DELETED',3],['lastFrom=2026-12-06&lastTo=2026-12-06',1]]){
      const response=await finance('GET',url+'&'+query);assert.equal(response.status,200);assert.equal(response.json.pagination.total,count,query);
    }
    const historical=(await finance('GET','/expenses/wallet/team?search=Wallet%20Phase8&fromDate=2026-12-07&toDate=2026-12-07')).json;
    assert.deepEqual(historical.summary,{members:6,balance:1069.98,credited:0,spent:0,deducted:0});
    assert.equal((await finance('GET','/expenses/wallet/team?search='+users[0].mobileNumber)).json.members[0].user.id,String(users[0]._id));
    assert.equal((await finance('GET',url+'&sort=latest')).json.members[0].user.id,String(users[0]._id));
    for(const query of ['minBalance=2&maxBalance=1','minBalance=-1','maxBalance=1.001','role=INVENTED','accountStatus=INACTIVE','balance=unassigned','lastFrom=2026-02-30','lastFrom=2026-12-07&lastTo=2026-12-01','role[$ne]=FIELD_EXECUTIVE'])assert.equal((await finance('GET',url+'&'+query)).status,400,query);
  }finally{await Tx.collection.deleteMany({user:{$in:ids}});await Wallet.collection.deleteMany({user:{$in:ids}});await User.collection.deleteMany({_id:{$in:ids}});await audits.collection.deleteMany({targetUser:{$in:ids}});}
});

test("wallet directory totals include more than 1000 verified staff without creating empty wallets",async()=>{
  const createdAt=new Date('2026-11-30T00:00:00Z'),auditAt=new Date('2026-12-01T00:00:00Z');
  const users=Array.from({length:1005},(_,index)=>({_id:new ctx.mongoose.Types.ObjectId(),fullName:`Directory Phase8 ${String(index).padStart(4,'0')}`,mobileNumber:`9656${String(index).padStart(6,'0')}`,email:`directory-phase8-${index}@test.dev`,password:'fixture-only',businessName:TENANT,role:'FIELD_EXECUTIVE',accountStatus:'ACTIVE',createdAt}));
  const ids=users.map(user=>user._id),audits=ctx.mongoose.model('RbacAuditLog'),walletsBefore=await Wallet.countDocuments();
  try{
    await User.collection.insertMany(users);
    await audits.collection.insertMany(ids.map(targetUser=>({businessName:TENANT,actor:manager._id,action:'user.created',targetType:'user',targetUser,createdAt:auditAt,changes:{}})));
    const result=await finance('GET','/expenses/wallet/team?search=Directory%20Phase8&limit=100&page=11&sort=name');
    assert.equal(result.status,200);assert.equal(result.json.summary.members,1005);assert.equal(result.json.pagination.total,1005);assert.equal(result.json.members.length,5);assert.equal(result.json.pagination.hasMore,false);assert.equal(result.json.members[4].user.name,'Directory Phase8 1004');
    assert.equal(result.json.summary.balance,0);assert.ok(result.json.members.every(row=>!row.hasWallet&&row.user.canTopUp&&row.balance===0&&row.lastTxAt===null));
    assert.equal(await Wallet.countDocuments(),walletsBefore,'read-only directory must not create wallets');
  }finally{await User.collection.deleteMany({_id:{$in:ids}});await audits.collection.deleteMany({targetUser:{$in:ids}});}
});

test("payout identifiers are finance-transfer-only; historical staff remain in authorized reports",async()=>{
  const doc=new Expense({refNo:`EXP-TEAM-${++serial}`,requestedBy:staff._id,requestedByName:staff.fullName,category:"miscellaneous",mainCategory:"others",amount:100,note:"Bank reimbursement",permissionFrom:{name:"Finance approver"},payTo:"self",payout:{method:"bank",holderName:"Bank Holder",ifsc:"SBIN0001234"}});
  doc.setAccountNumber("001234567890");await doc.save();
  const full=(await finance("GET",`/expenses/team/${doc.id}`)).json.data;
  assert.equal(full.payout.accountNumber,"001234567890");assert.ok(!JSON.stringify(full).includes("accountNumberEnc"));
  assert.equal((await finance("GET",`/expenses/${doc.id}`)).json.data.payout.accountNumber,"001234567890","the supplied detail endpoint uses the same authorized review logic");
  const configured=process.env.EXPENSE_ENC_KEY;
  try{
    process.env.EXPENSE_ENC_KEY="a-runtime-key-change-is-not-a-valid-reconfiguration";
    assert.equal((await finance("GET","/expenses/team/meta")).json.data.bankPayoutAvailable,false);
    const unavailable=(await finance("GET",`/expenses/team/${doc.id}`)).json.data;
    assert.equal(unavailable.payout.accountNumber,"••••7890");assert.equal(unavailable.payoutIdentifiersRevealed,false);
  }finally{process.env.EXPENSE_ENC_KEY=configured;}
  const masked=(await reader("GET",`/expenses/team/${doc.id}`)).json.data;
  assert.equal(masked.payout.accountNumber,"••••7890");
  assert.equal((await other("GET",`/expenses/team/${doc.id}`)).status,404);
  await User.updateOne({_id:staff._id},{$set:{accountStatus:"DELETED"}});
  const wallets=(await finance("GET","/expenses/wallet/team?search="+encodeURIComponent(staff.fullName))).json;
  assert.equal(wallets.members.length,1);assert.equal(wallets.members[0].user.active,false);
  assert.equal((await finance("POST","/expenses/wallet/topup",move())).status,409);
  assert.equal((await finance("GET","/expenses/team")).json.pagination.total>0,true);
});
