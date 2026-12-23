import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createMembership,yearHex,adminActor} from './core.mjs';

const key=(pk,sk)=>pk+'\0'+sk;
function store(){
 const map=new Map();
 return {
  map,
  get:async(pk,sk)=>structuredClone(map.get(key(pk,sk))||null),
  tx:async ops=>{
   const seen=new Set();
   for(const o of ops){
    const {pk,sk}=o.put||o.del||o.check, k=key(pk,sk), old=map.get(k);
    assert(!seen.has(k),'Duplicate operation within transaction');seen.add(k);
    if(o.old===undefined?!!old:old?.rev!==o.old)throw Object.assign(new Error('Conflict'),{name:'TransactionCanceledException'});
   }
   for(const o of ops){
    if(o.put)map.set(key(o.put.pk,o.put.sk),structuredClone(o.put));
    if(o.del)map.delete(key(o.del.pk,o.del.sk));
   }
  },
  query:async(pk,{prefix=''}={})=>({items:[...map.values()].filter(x=>x.pk===pk&&x.sk.startsWith(prefix)).sort((a,b)=>a.sk.localeCompare(b.sk)).map(x=>structuredClone(x)),cursor:null}),
  list:async ix=>({items:[...map.values()].filter(x=>x.ix===ix).map(x=>structuredClone(x)),cursor:null})
 };
}
const admin={sub:'test-admin','cognito:groups':'[Admins]',token_use:'id'};
const original={
 open:true,academicYear:'2026-2027',validFrom:'2026-08-01',validTo:'2027-06-30',eligiblePrograms:['CpE'],yearLevels:['1','2','3'],
 studentEmailDomain:'school.example',contactEmail:'club@example.org',privacyNotice:'Approved policy for synthetic tests.',prefix:'AWSSBG-CDM',
 payment:{newFee:75,renewalFee:50,reactivationFee:50,accountName:'Example',mobileNumber:'09123456789',qrUrl:'https://example.org/qr.png',
  formUrl:'https://forms.gle/example',formReviewUrl:'https://docs.google.com/forms/d/example/edit',formReferenceEntry:'entry.123'},
 community:{discord:'https://discord.gg/synthetic'}
};
const profile={type:'new',firstName:'Ari',middleName:'',lastName:'Example',birthdate:'2005-01-01',studentNumber:'2026-1002',
 program:'CpE',yearLevel:'1',institutionalEmail:'ari@school.example',personalEmail:'ari@private.example',privacyAccepted:true};
const another={...profile,studentNumber:'2026-1003',institutionalEmail:'kai@school.example',personalEmail:'kai@private.example'};
async function fx(randomHex){
 let now=Date.parse('2026-12-01T12:00:00Z');
 const db=store(), sent=[];
 const route=createMembership({db,otpSecret:'test-key-'.repeat(8),clock:()=>now,otpCode:()=> '045678',randomHex,sendEmail:async x=>{sent.push(x);}});
 function call(path,{method='GET',b,token,claims,params}={}){
  return route({rawPath:path,requestContext:{authorizer:claims?{jwt:{claims}}:null,http:{method,sourceIp:'127.0.0.1'}},
   headers:token?{Authorization:'Bearer '+token}:{},body:b?JSON.stringify(b):null,queryStringParameters:params});
 }
 const api=(section,method,b)=>call('/admin/membership/'+section,{method,b,claims:admin});
 await api('settings','PUT',original);
 const code=async(profile,purpose='apply',token)=>{
  const {challengeId}=await call('/membership/verification/start',{method:'POST',b:{email:profile,purpose},token});
  return call('/membership/verification/confirm',{method:'POST',b:{challengeId,code:'045678'}});
 };
 async function apply(p=profile,type=p.type,purpose='apply'){
  const {sessionToken}=await code(p.institutionalEmail,purpose);
  const out=await call('/membership/applications',{method:'POST',b:{...p,type},token:sessionToken});
  return {out,sessionToken};
 }
 const act=(ref,action,payload={})=>api('applications/'+ref+'/action','POST',{action,remarks:'Reviewed synthetic test',...payload});
 return {db,call,api,code,apply,act,sent,tick:x=>{now+=x;},date:x=>{now=Date.parse(x);}};
}
const reject=(p,status)=>assert.rejects(p,e=>e.status===status);
test('academic year encoding and authorization fail closed',()=>{
 assert.equal(yearHex('2026–2027'),'0A43');assert.equal(yearHex('2027-2028'),'0AA8');
 assert.throws(()=>yearHex('2026-2028'),e=>e.status===400);
 assert.throws(()=>adminActor({requestContext:{authorizer:{jwt:{claims:{...admin,'cognito:groups':'NotAdmins'}}}}}),e=>e.status===403);
 assert.throws(()=>adminActor({requestContext:{authorizer:{jwt:{claims:{...admin,token_use:'access'}}}}}),e=>e.status===403);
});
test('public redaction, OTP attempts expiry and replay, anonymous denial',async()=>{
 const f=await fx();
 const s=await f.call('/membership/settings');assert.equal(s.studentEmailDomain,'school.example');
 assert(!JSON.stringify(s).includes('discord.gg'));assert(!JSON.stringify(s).includes('09123456789'));
 await reject(f.call('/admin/membership/settings'),403);
 await reject(f.call('/membership/my-membership'),401);
 await reject(f.call('/membership/verification/start',{method:'POST',b:{purpose:'apply',email:'wrong@example.com'}}),400);
 const init=()=>f.call('/membership/verification/start',{method:'POST',b:{purpose:'apply',email:profile.institutionalEmail}});
 const verify=(challengeId,code)=>f.call('/membership/verification/confirm',{method:'POST',b:{challengeId,code}});
 const {challengeId}=await init();
 for(let i=0;i<5;i++)await reject(verify(challengeId,'123456'),400);
 await reject(verify(challengeId,'045678'),400);
 const expire=(await init()).challengeId;
 f.tick(600001);
 await reject(verify(expire,'045678'),400);
 const id=(await init()).challengeId;
 assert((await verify(id,'045678')).sessionToken);
 await reject(verify(id,'045678'),400);
});
test('application, correction, payment reservation, concurrent idempotent approval and random collision',async()=>{
 const picks=['8F2A9C4E','8F2A9C4E','1234ABCD','2234ABCD','3234ABCD'];
 const f=await fx(()=>picks.shift());
 const {out,sessionToken}=await f.apply();
 const ref=out.application.reference;
 assert.equal(out.application.status,'awaiting_payment');assert.equal(out.payment.fee,75);assert(!out.application.membershipId);
 let again=await f.call('/membership/applications',{method:'POST',b:profile,token:sessionToken});assert.equal(again.application.reference,ref);
 const track=await f.call('/membership/my-applications',{token:sessionToken});assert.equal(track.applications.length,1);assert(!track.applications[0].birthdate);
 await reject(f.act(ref,'approve'),409);
 const recipientNotVerified=await f.code(profile.personalEmail,'track');
 assert.equal((await f.call('/membership/my-applications',{token:recipientNotVerified.sessionToken})).applications.length,0);
 await f.act(ref,'correct',{publicNote:'Check spelling'});
 await reject(f.act(ref,'approve'),409);
 again=await f.call('/membership/applications',{method:'POST',b:{...profile,lastName:'Corrected'},token:sessionToken});
 assert.equal(again.application.status,'under_review');
 await f.act(ref,'verify',{transactionRef:'TX-123456'});
 const res=await Promise.all([f.act(ref,'approve'),f.act(ref,'approve')]);
 assert.equal(res[0].application.membershipId,'AWSSBG-CDM-8F2A9C4E0A43');
 assert.equal(res[0].application.membershipId,res[1].application.membershipId);
 assert.equal([...f.db.map.values()].filter(x=>x.ix==='MEMBERS').length,1);
 assert.equal([...f.db.map.values()].filter(x=>x.pk==='MAIL#'+ref+'-approved').length,1);
 const second=(await f.apply(another)).out.application.reference;
 await reject(f.act(second,'verify',{transactionRef:'tx123456'}),409);
 await f.act(second,'waive');
 assert.notEqual((await f.act(second,'approve')).application.membershipId,res[0].application.membershipId);
 assert.equal((await f.api('analytics')).analytics.currentActive,2);
});
test('renewal and later reactivation keep the same ID across rebranding; restrictions dominate',async()=>{
 const f=await fx();
 const r=(await f.apply()).out.application.reference;
 await f.act(r,'waive');
 const adminA=(await f.act(r,'approve')).application, id=adminA.membershipId;
 const settingsFor=(year,prefix)=>({...original,academicYear:year,prefix,validFrom:year.slice(0,4)+'-08-01',validTo:year.slice(5)+'-06-30'});
 f.date('2027-08-30T00:00:00Z');
 await f.api('settings','PUT',settingsFor('2027-2028','AWSSBG-APEX'));
 const renewal=(await f.apply(profile,'renewal','member')).out.application.reference;
 await f.act(renewal,'waive');assert.equal((await f.act(renewal,'approve')).application.membershipId,id);
 f.date('2030-09-01T00:00:00Z');
 await f.api('settings','PUT',settingsFor('2030-2031','AWSSBG-APEX'));
 const {sessionToken}=await f.code(profile.institutionalEmail,'member');
 assert.deepEqual((await f.call('/membership/my-membership',{token:sessionToken})).eligibility,{renewal:false,reactivation:true});
 await f.api('members/'+adminA.memberUuid+'/action','POST',{action:'revoke',remarks:'Synthetic restriction'});
 await reject(f.call('/membership/applications',{method:'POST',b:{...profile,type:'reactivation'},token:sessionToken}),409);
 await f.api('members/'+adminA.memberUuid+'/action','POST',{action:'reinstate',remarks:'Synthetic reinstatement'});
 const again=(await f.call('/membership/applications',{method:'POST',b:{...profile,type:'reactivation'},token:sessionToken})).application.reference;
 await f.act(again,'waive');assert.equal((await f.act(again,'approve')).application.membershipId,id);
 const h=(await f.api('members/'+adminA.memberUuid)).memberships;
 assert.deepEqual(h.map(x=>x.academicYear),['2026-2027','2027-2028','2030-2031']);
});
test('manual member retry, settings closed, and verified personal identity fallback',async()=>{
 const f=await fx();
 await f.api('settings','PUT',{...original,open:false});
 await reject(f.apply(),403);
 const manual={...profile,academicYear:'2026-2027',paymentStatus:'waived',reason:'Exceptional case',sendEmail:false};
 const a=(await f.api('members','POST',manual)).application;
 const retry=(await f.api('members','POST',manual)).application;
 assert.equal(a.membershipId,retry.membershipId);
 assert.equal([...f.db.map.values()].filter(x=>x.ix==='OUTBOX').length,0);
 await f.api('settings','PUT',original);
 const {sessionToken}=await f.code(another.institutionalEmail);
 assert((await f.code(another.personalEmail,'personal',sessionToken)).personalVerified);
 const n=(await f.call('/membership/applications',{method:'POST',b:another,token:sessionToken})).application.reference;
 await f.act(n,'waive');await f.act(n,'approve');
 const verified=await f.code(another.personalEmail,'member');
 assert((await f.call('/membership/my-membership',{token:verified.sessionToken})).member.membershipId);
});

test('blank payment placeholders save while closed but cannot open applications',async()=>{
 const f=await fx();
 const placeholder={...original,open:false,payment:{newFee:75,renewalFee:50,reactivationFee:50,accountName:'',mobileNumber:'',qrUrl:'',formUrl:''}};
 const saved=await f.api('settings','PUT',placeholder);
 assert.equal(saved.settings.payment.formUrl,'');
 const publicView=await f.call('/membership/settings');
 assert.equal(publicView.open,false);
 assert.equal(publicView.paymentReady,false);
 assert.equal(publicView.payment,undefined);
 await reject(f.api('settings','PUT',{...placeholder,open:true}),400);
 await reject(f.apply(),403);
});
