// Offline audit by default. Never upload browser exports or migration manifests to GitHub.
import {readFile} from 'node:fs/promises';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {yearHex} from './core.mjs';

const clean=x=>typeof x==='string'?x.normalize('NFKC').trim():'';
const date=x=>/^\d{4}-\d{2}-\d{2}$/.test(x)&&!isNaN(Date.parse(x))&&new Date(x).toISOString().slice(0,10)===x;
const mail=x=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x);
const student=x=>clean(x).toUpperCase().replace(/[\s-]/g,'');
const yr=x=>clean(x).replace(/[–—]/g,'-');
const key=(pk,sk)=>({pk,sk,rev:0});
const scope=x=>clean(x).toLowerCase();

export function auditManifest(rows){
  if(!Array.isArray(rows))throw Error('Use a private JSON array of independently reviewed members.');
  const issues=[], prepared=[], usedIds=new Set(), usedHex=new Set(), usedStudents=new Set(), usedEmails=new Set(),uids=new Set();
  for(const [i,row] of rows.entries()){
    const errors=[];
    const fail=x=>errors.push(x), index=i+1;
    if(!row||typeof row!=='object'){issues.push({row:index,issues:['Invalid row']});continue;}
    const identity=Object.fromEntries(['firstName','middleName','lastName','studentNumber','birthdate','institutionalEmail','personalEmail','joiningAcademicYear','membershipId','uuid','reviewedBy','reviewReference','restriction'].map(k=>[k,clean(row[k])]));
    identity.studentNumber=student(identity.studentNumber);
    identity.institutionalEmail=scope(identity.institutionalEmail);
    identity.personalEmail=scope(identity.personalEmail);
    identity.joiningAcademicYear=yr(identity.joiningAcademicYear);
    if(row.reviewed!==true||!identity.reviewedBy||!identity.reviewReference)fail('Missing human review and evidence reference');
    if(!identity.firstName||!identity.lastName||!date(identity.birthdate))fail('Missing verified name or birthdate');
    if(!/^[A-Z0-9]{4,28}$/.test(identity.studentNumber)||usedStudents.has(identity.studentNumber))fail('Invalid or duplicate student number');
    if(!mail(identity.institutionalEmail)||usedEmails.has(identity.institutionalEmail))fail('Invalid or duplicate institutional email');
    if(identity.personalEmail&&!mail(identity.personalEmail))fail('Invalid personal email');
    if(identity.uuid&&(!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(identity.uuid)||uids.has(identity.uuid)))fail('Invalid or duplicate UUID');
    let suffix;
    try{suffix=yearHex(identity.joiningAcademicYear);}catch{fail('Unverified or invalid joining academic year');}
    const matched=/-([0-9A-F]{8})([0-9A-F]{4})$/.exec(identity.membershipId);
    if(identity.membershipId&&(!/^[A-Z0-9][A-Z0-9-]{2,79}$/.test(identity.membershipId)||usedIds.has(identity.membershipId)))fail('Invalid or duplicate historical ID; resolve manually');
    if(matched&&(matched[2]!==suffix||usedHex.has(matched[1])))fail('Conflicting joining year or duplicate random ID segment');
    if(identity.restriction&&!['suspended','revoked','alumni'].includes(identity.restriction))fail('Invalid restriction');
    const seen=new Set();
    const terms=Array.isArray(row.terms)?row.terms.map(t=>({
      academicYear:yr(t?.academicYear),program:clean(t?.program),yearLevel:clean(t?.yearLevel),type:clean(t?.type),validFrom:clean(t?.validFrom),validTo:clean(t?.validTo),
      approvedAt:clean(t?.approvedAt),paymentStatus:clean(t?.paymentStatus),transactionRef:clean(t?.transactionRef).toUpperCase().replace(/[\s-]/g,'')
    })).sort((a,b)=>a.academicYear.localeCompare(b.academicYear)):[];
    if(!terms.length||terms[0].academicYear!==identity.joiningAcademicYear||terms[0].type!=='new'||terms.length>35)fail('First verified term must match the joining year; maximum 35 verified terms per row');
    for(const t of terms){
      try{yearHex(t.academicYear);}catch{fail('Invalid historical academic year');}
      if(seen.has(t.academicYear)||!t.program||!t.yearLevel||!['new','renewal','reactivation'].includes(t.type)||!date(t.validFrom)||!date(t.validTo)||t.validFrom>t.validTo||!date(t.approvedAt))
        fail('Missing, invalid or duplicate verified term details');
      if(t.paymentStatus&&!['verified','waived'].includes(t.paymentStatus))fail('Invalid historical payment status');
      if(t.transactionRef&&(!/^[A-Z0-9]{6,45}$/.test(t.transactionRef)||t.paymentStatus!=='verified'))fail('Invalid historical verified reference');
      seen.add(t.academicYear);
    }
    if(errors.length){issues.push({row:index,issues:[...new Set(errors)]});continue;}
    usedIds.add(identity.membershipId);if(matched)usedHex.add(matched[1]);usedStudents.add(identity.studentNumber);usedEmails.add(identity.institutionalEmail);uids.add(identity.uuid);
    prepared.push({identity,terms,randomHex:matched?.[1],index});
  }
  const txn=new Set();
  for(const row of prepared)for(const term of row.terms)if(term.transactionRef){
    if(txn.has(term.transactionRef))issues.push({row:row.index,issues:['Duplicate historical GCash reference']});
    txn.add(term.transactionRef);
  }
  return {prepared,issues};
}
export async function importManifest(prepared,{db,indexKey,prefix,actor,now=new Date().toISOString(),generateHex=()=>randomBytes(4).toString('hex').toUpperCase()}){
  if(!indexKey||indexKey.length<32||!actor||!/^[A-Z][A-Z0-9-]{1,23}$/.test(prefix))throw Error('Configure migration environment and actor first.');
  const results=[];
  for(const {identity,terms,randomHex,index} of prepared){
    const existing=await db.get('STUDENT#'+identity.studentNumber,'UNIQUE');
    if(existing){
      const m=await db.get('MEM#'+existing.uuid,'IDENTITY');
      const provenance=await db.get('MIGRATION#'+existing.uuid,'SOURCE');
      if(m?.institutionalEmail===identity.institutionalEmail&&provenance?.reference===identity.reviewReference&&m.joiningAcademicYear===identity.joiningAcademicYear&&(!identity.membershipId||identity.membershipId===m.membershipId))
        {results.push({row:index,status:'already_imported'});continue;}
      results.push({row:index,status:'conflict'});break;
    }
    let done=false;
    for(let tries=0;tries<10;tries++){
      const uuid=identity.uuid||randomUUID(), h=randomHex||(!identity.membershipId?generateHex():'');
      const id=identity.membershipId||prefix+'-'+h+yearHex(identity.joiningAcademicYear);
      const pk='MEM#'+uuid, latest=terms.at(-1), emailHash=createHmac('sha256',indexKey).update(identity.institutionalEmail).digest('hex');
      const jobs=[
        {...key(pk,'IDENTITY'),uuid,membershipId:id,randomHex:h,firstName:identity.firstName,middleName:identity.middleName,lastName:identity.lastName,
          birthdate:identity.birthdate,studentNumber:identity.studentNumber,institutionalEmail:identity.institutionalEmail,
          personalEmail:identity.personalEmail,verifiedPersonal:'',joiningAcademicYear:identity.joiningAcademicYear,
          restriction:identity.restriction||null,program:latest.program,yearLevel:latest.yearLevel,firstApprovalAt:terms[0].approvedAt+'T00:00:00.000Z',
          createdAt:now,updatedAt:now,ix:'MEMBERS',ixSort:now+'#'+uuid},
        {...key('ID#'+id,'UNIQUE'),uuid},{...key('STUDENT#'+identity.studentNumber,'UNIQUE'),uuid},{...key('EMAIL#'+emailHash,'UNIQUE'),uuid},
        {...key('MIGRATION#'+uuid,'SOURCE'),reference:identity.reviewReference,reviewedBy:identity.reviewedBy,actor,at:now},
        {...key('AUDIT#'+uuid,now+'#migration'),actor,action:'historical_import',at:now}
      ];
      if(h)jobs.push({...key('HEX#'+h,'UNIQUE'),uuid});
      for(const t of terms){
        const {approvedAt,...rest}=t;
        jobs.push({...key(pk,'TERM#'+t.academicYear),...rest,approvedAt:approvedAt+'T00:00:00.000Z',status:'approved',uuid,membershipId:id,ix:'ROSTER#'+t.academicYear,ixSort:approvedAt+'#'+uuid});
        if(t.transactionRef)jobs.push({...key('PAYMENT#'+t.transactionRef,'UNIQUE'),migrationUuid:uuid});
      }
      try {
        await db.tx(jobs.map(put=>({put})));
        results.push({row:index,status:'imported'});done=true;break;
      }catch(e){
        if(!['TransactionCanceledException','ConditionalCheckFailedException'].includes(e?.name))throw e;
        if(!identity.membershipId && (await db.get('HEX#'+h,'UNIQUE')||await db.get('ID#'+id,'UNIQUE')))continue;
        break;
      }
    }
    if(!done){results.push({row:index,status:'conflict'});break;}
  }
  return results;
}
async function main(){
  const args=process.argv.slice(2), file=args.find(x=>!x.startsWith('--'));
  if(!file)throw Error('Usage: node migrate.mjs reviewed.json [--apply]');
  const {prepared,issues}=auditManifest(JSON.parse(await readFile(file,'utf8')));
  console.log(JSON.stringify({ready:prepared.length,issues},null,2));
  if(issues.length){process.exitCode=2;return;}
  if(!args.includes('--apply'))return;
  const db=await import('./aws.mjs');
  if(!process.env.MEMBERSHIP_TABLE||process.env.MIGRATION_TARGET!==process.env.MEMBERSHIP_TABLE)throw Error('Set matching explicit table and migration target.');
  const settings=await db.get('SETTINGS','CONFIG');
  if(!settings||settings.open)throw Error('Configure the target table first and keep recruitment closed during migration.');
  const result=await importManifest(prepared,{db,indexKey:process.env.INDEX_SECRET,prefix:settings.prefix,actor:process.env.MIGRATION_ACTOR});
  console.log(JSON.stringify(result,null,2));
  if(result.some(x=>x.status==='conflict'))process.exitCode=3;
}
if(process.argv[1]&&import.meta.url===new URL(process.argv[1],'file:').href)main().catch(e=>{
  console.error(e.name==='Error'?e.message:'Migration failed ('+e.name+').');process.exitCode=1;
});
