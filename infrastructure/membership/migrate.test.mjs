import {test} from 'node:test';
import assert from 'node:assert/strict';
import {auditManifest,importManifest} from './migrate.mjs';
const reviewed={reviewed:true,reviewedBy:'Officer test',reviewReference:'Roster 001 test',
 firstName:'Ari',lastName:'Example',birthdate:'2004-06-01',studentNumber:'2026-0001',institutionalEmail:'ari@school.test',
 joiningAcademicYear:'2026-2027',membershipId:'AWSSBG-CDM-8F2A9C4E0A43',terms:[
  {academicYear:'2026-2027',program:'CpE',yearLevel:'1',type:'new',validFrom:'2026-08-01',validTo:'2027-06-30',approvedAt:'2026-08-20',paymentStatus:'waived'}
 ]};
test('migration rejects missing evidence, duplicate identity and guessed joining year',()=>{
 const {prepared,issues}=auditManifest([reviewed,{...reviewed},{...reviewed,joiningAcademicYear:'',reviewed:false}]);
 assert.equal(prepared.length,1);assert.equal(issues.length,2);
 assert.equal(auditManifest([{...reviewed,membershipId:'AWSSBG-CDM-8F2A9C4E09DE'}]).issues.length,1);
});
test('migration preserves historical ID and reruns without writing another identity',async()=>{
 const rows=auditManifest([reviewed]).prepared,m=new Map();
 const db={get:async (pk,sk)=>m.get(pk+'/'+sk),tx:async ops=>{
  for(const {put} of ops)assert(!m.has(put.pk+'/'+put.sk));
  for(const {put} of ops)m.set(put.pk+'/'+put.sk,put);
 }};
 const options={db,indexKey:'i'.repeat(64),prefix:'AWSSBG-APEX',actor:'test'};
 assert.equal((await importManifest(rows,options))[0].status,'imported');
 assert(m.has('ID#'+reviewed.membershipId+'/UNIQUE'));
 assert.equal((await importManifest(rows,options))[0].status,'already_imported');
 assert.equal([...m.values()].filter(x=>x.sk==='IDENTITY').length,1);
 assert.equal([...m.values()].filter(x=>x.ix==='OUTBOX').length,0);
});
