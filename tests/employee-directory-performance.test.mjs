import {test} from 'node:test';
import assert from 'node:assert/strict';
import {startTestApp,client,createUserAndLogin} from './helpers/harness.mjs';

test('employee directory returns accurate badge counts without permission matrices and preserves scope/default contract',async t=>{
 const ctx=await startTestApp();t.after(()=>ctx.stop());
 const admin=await createUserAndLogin(ctx.base,{businessName:'Directory fixture'});
 const staff=await createUserAndLogin(ctx.base,{role:'BOOKING_EXECUTIVE',businessName:'Directory fixture'});
 const outsider=await createUserAndLogin(ctx.base,{businessName:'Other directory fixture'});
 const {default:User}=await import('../src/models/user.model.js');
 await User.updateOne({_id:staff.user.id},{$set:{permissionOverrides:{'page.bookings.view':'deny'}}});
 const api=client(ctx.base,admin.token),old=await api('GET','/auth/employees'),directory=await api('GET','/auth/employees?view=directory');
 assert.equal(old.status,200);assert.equal(directory.status,200);
 assert.deepEqual(directory.json.data.map(({accessOverrideCount,...row})=>row),old.json.data);
 assert.equal(directory.json.data.length,1);assert.equal(directory.json.data[0]._id,staff.user.id);assert.equal(directory.json.data[0].accessOverrideCount,1);
 for(const row of [...old.json.data,...directory.json.data])for(const key of ['permissionOverrides','password','refreshToken','effectivePermissions','rolePermissions'])assert.equal(key in row,false,key);
 assert.equal('accessOverrideCount' in old.json.data[0],false,'default mobile response unchanged');
 const authorized=await api('GET',`/auth/employees/${staff.user.id}/permissions`);assert.equal(authorized.status,200);assert.equal(Object.keys(authorized.json.data.overrides).length,directory.json.data[0].accessOverrideCount);
 await User.updateOne({_id:staff.user.id},{$set:{permissionOverrides:{}}});
 assert.equal((await api('GET','/auth/employees?view=directory')).json.data[0].accessOverrideCount,0);
 assert.equal((await client(ctx.base)('GET','/auth/employees?view=directory')).status,401);
 assert.equal((await client(ctx.base,staff.token)('GET','/auth/employees?view=directory')).status,403);
 assert.ok(!(await client(ctx.base,outsider.token)('GET','/auth/employees?view=directory')).json.data.some(row=>row._id===staff.user.id));
 await User.updateOne({_id:staff.user.id},{$set:{deletedAt:new Date()}});
 assert.equal((await api('GET','/auth/employees?view=directory')).json.data.length,0);
});
