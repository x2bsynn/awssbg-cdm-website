import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';

export class Problem extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new Problem(status, message); };
const str = (x, max = 120) => typeof x === 'string' ? x.normalize('NFKC').trim().slice(0,max) : '';
const upper = x => str(x).toUpperCase();
const email = x => str(x,254).toLowerCase();
const validEmail = x => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x);
const old = item => item.rev;
const next = (item, change) => ({...item,...change,rev:item.rev+1});
const put = (item, prev) => prev ? {put:item,old:old(prev)} : {put:item};
const rec = (pk, sk, fields = {}) => ({pk,sk,rev:0,...fields});
const errorConflict = err => ['TransactionCanceledException','ConditionalCheckFailedException','TransactionConflictException'].includes(err?.name);
const typeNames = {new:'New membership',renewal:'Membership renewal',reactivation:'Membership reactivation'};
const activeStates = new Set(['suspended','revoked','alumni']);
const terminal = new Set(['approved','declined','withdrawn']);
const day = x => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(x ?? '')) return false;
  const d = new Date(x);
  return !isNaN(d) && d.toISOString().slice(0,10) === x;
};
const datePK = y => 'TERM#'+y;
const studentNo = x => upper(x).replace(/[\s-]/g,'');
const normalizedAy = x => str(x).replace(/[–—]/g,'-');
export function yearHex(x) {
  const m = /^(20\d{2})-(20\d{2})$/.exec(normalizedAy(x));
  if (!m || +m[2] !== +m[1]+1) fail(400,'Enter an academic year such as 2026-2027.');
  return Number(m[1].slice(2)+m[2].slice(2)).toString(16).toUpperCase().padStart(4,'0');
}
const yr = y => +y.slice(0,4);
const html = x => String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const contact = s => s.contactEmail ? ['Questions? '+s.contactEmail] : [];
const mail = (id,to,subject,lines,now) => rec('MAIL#'+id,'JOB',{
  ix:'OUTBOX',ixSort:now+'#'+id,to,subject,text:lines.filter(Boolean).join('\n\n'),
  html:'<!doctype html><html><body style="background:#edf3fa;color:#102344;padding:24px;font-family:system-ui"><main style="max-width:620px;margin:auto;background:white;padding:28px;border-radius:16px"><p>AWS Student Builder Group · Colegio de Muntinlupa</p><h1>'+html(subject)+'</h1>'+lines.filter(Boolean).map(x=>'<p>'+html(x)+'</p>').join('')+'</main></body></html>',
  attempts:0,status:'queued'
});
const pack = x => {
  if (!x) return null;
  const {pk,sk,rev,ix,ixSort,...rest}=x;
  return rest;
};
const payment = (s,type) => {
  const p = s.payment||{};
  return {
    fee:p[type==='new'?'newFee':type==='renewal'?'renewalFee':'reactivationFee'],
    accountName:p.accountName,mobileNumber:p.mobileNumber,qrUrl:p.qrUrl,
    formUrl:p.formUrl,formReferenceEntry:p.formReferenceEntry,instructions:p.instructions,
    refundInstructions:p.refundInstructions,contactEmail:s.contactEmail
  };
};
const publicApp = a => {
  const {reference,status,paymentStatus,type,academicYear,submittedAt,paymentSnapshot,publicNote} = a;
  return {reference,status,paymentStatus,type,academicYear,submittedAt,paymentSnapshot,publicNote};
};
const defaults = {open:false, prefix:'AWSSBG-CDM',academicYear:'',validFrom:'',validTo:'',
  openAt:'',closeAt:'',renewalDeadline:'',eligiblePrograms:[],yearLevels:[],studentEmailDomain:'',
  privacyNotice:'',announcement:'',contactEmail:'',eligibilityRequirements:'',
  payment:{},community:{}};
const dateTime = x => {
  if (!x) return '';
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?$/.test(x) || !day(x.slice(0,10))) fail(400,'Enter a valid recruitment date.');
  const d = new Date(x.length===10?x+'T00:00+08:00':/[Z+-]\d{0,2}:?\d{0,2}$/.test(x.split('T')[1])?x:x+'+08:00');
  if(isNaN(d)) fail(400,'Enter a valid recruitment date.');
  return d.toISOString();
};
const safeUrl = (x, regex) => {
  if (!x) return '';
  let u;
  try { u = new URL(x); } catch { fail(400,'Use a valid HTTPS URL.'); }
  if (u.protocol !== 'https:' || u.username || u.password || (regex && !regex.test(u.hostname))) fail(400,'Use a valid approved HTTPS URL.');
  return u.href;
};
const hasPaymentDetails = s => {
  const p = s.payment || {};
  return !!(p.accountName && p.mobileNumber && p.formUrl && p.qrUrl &&
    ['newFee','renewalFee','reactivationFee'].every(k=>Number.isFinite(p[k]) && p[k]>=0));
};
function config(body) {
  const s = {...defaults};
  s.open = body.open === true;
  s.prefix = upper(body.prefix||s.prefix);
  if (!/^[A-Z][A-Z0-9-]{1,23}$/.test(s.prefix)) fail(400,'Check the organization prefix.');
  s.academicYear = normalizedAy(body.academicYear);
  if (s.academicYear) yearHex(s.academicYear);
  s.validFrom = str(body.validFrom);
  s.validTo = str(body.validTo);
  if ((s.validFrom || s.validTo) && (!day(s.validFrom)||!day(s.validTo)||s.validTo<s.validFrom)) fail(400,'Enter a valid membership period.');
  for (const k of ['openAt','closeAt','renewalDeadline']) s[k] = dateTime(str(body[k]));
  if (s.openAt && s.closeAt && s.closeAt < s.openAt) fail(400,'Recruitment cannot close before it opens.');
  s.studentEmailDomain = str(body.studentEmailDomain).toLowerCase().replace(/^@/,'');
  if (s.studentEmailDomain && !validEmail('x@'+s.studentEmailDomain)) fail(400,'Check the school email domain.');
  s.contactEmail = email(body.contactEmail);
  if (s.contactEmail && !validEmail(s.contactEmail)) fail(400,'Check the contact email.');
  for (const k of ['eligiblePrograms','yearLevels']) s[k] = Array.isArray(body[k]) ? [...new Set(body[k].map(x=>str(x,100)).filter(Boolean))].slice(0,50) : [];
  for (const k of ['privacyNotice','announcement','eligibilityRequirements','alumniPolicy','renewalPolicy','reactivationPolicy']) s[k]=str(body[k],3000);
  const p = body.payment || {};
  for (const k of ['newFee','renewalFee','reactivationFee']) {
    if (p[k] === undefined || p[k] === '') continue;
    const n = Number(p[k]);
    if (!Number.isFinite(n) || n<0 || n>100000 || Math.abs(n*100-Math.round(n*100))>1e-5) fail(400,'Enter a valid fee.');
    s.payment[k]=n;
  }
  for(const k of ['accountName','mobileNumber','formReferenceEntry','instructions','refundInstructions']) s.payment[k]=str(p[k],2000);
  if (s.payment.mobileNumber && !/^(?:\+63|0)9\d{9}$/.test(s.payment.mobileNumber)) fail(400,'Enter a valid GCash mobile number.');
  if (s.payment.formReferenceEntry && !/^entry\.\d+$/.test(s.payment.formReferenceEntry)) fail(400,'Invalid Google Form field key.');
  s.payment.formUrl = safeUrl(p.formUrl,/^(forms\.gle|docs\.google\.com)$/i);
  s.payment.formReviewUrl = safeUrl(p.formReviewUrl,/^docs\.google\.com$/i);
  s.payment.qrUrl = safeUrl(p.qrUrl);
  s.emailRemindersEnabled=body.emailRemindersEnabled===true;
  if(Array.isArray(body.reminderDays)){
    s.reminderDays=[...new Set(body.reminderDays.map(Number))].filter(n=>Number.isInteger(n)&&n>=1&&n<=90).slice(0,8);
  }else s.reminderDays=[7];
  s.expirationNotificationsEnabled=body.expirationNotificationsEnabled===true;
  for (const k of ['messenger','discord','facebook','website']) s.community[k] = safeUrl(body.community?.[k]);
  s.community.guidelines = str(body.community?.guidelines,2000);
  if (s.open && !(s.academicYear && s.validFrom && s.validTo && s.eligiblePrograms.length && s.yearLevels.length &&
      s.studentEmailDomain && s.privacyNotice && s.contactEmail && hasPaymentDetails(s)))
    fail(400,'Complete the academic year, privacy, school email, programs, year levels and payment settings before opening.');
  return s;
}
const canApply = (s, now) => s.open && hasPaymentDetails(s) && (!s.openAt||s.openAt<=now)&&(!s.closeAt||s.closeAt>now);
function identity(body,s,now) {
  const data = {firstName:str(body.firstName,80),middleName:str(body.middleName,80),lastName:str(body.lastName,80),
    birthdate:str(body.birthdate),studentNumber:studentNo(body.studentNumber),program:str(body.program,100),
    yearLevel:str(body.yearLevel,100),institutionalEmail:email(body.institutionalEmail),personalEmail:email(body.personalEmail)};
  if (!data.firstName || !data.lastName || !day(data.birthdate) || data.birthdate >= now.slice(0,10) ||
      !/^[A-Z0-9]{4,28}$/.test(data.studentNumber) || !s.eligiblePrograms.includes(data.program) ||
      !s.yearLevels.includes(data.yearLevel) || !validEmail(data.institutionalEmail) ||
      data.institutionalEmail.split('@')[1] !== s.studentEmailDomain || !validEmail(data.personalEmail))
    fail(400,'Check the required fields, school email, student number, program and year level.');
  return data;
}
const jsDay = instant => new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Manila',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(instant));
const current = (m,term,now) => activeStates.has(m.restriction) ? m.restriction : (term && term.validFrom<=jsDay(now) && term.validTo>=jsDay(now) ? 'active' : 'inactive');
const effectiveTerm = (t,now) => ({...pack(t),status:jsDay(now)>t.validTo?'expired':jsDay(now)<t.validFrom?'scheduled':'active'});
const statusMsg = 'This request changed. Reload and try again.';
const iso = x => new Date(x).toISOString();
const detail = x=>str(x,800);
const requireNote = b=>{const r=detail(b.remarks||b.reason);if(!r)fail(400,'Enter a reason for this action.');return r;};
export const adminActor = event => {
  const p = event.requestContext?.authorizer?.jwt?.claims;
  const groups = p?.['cognito:groups'];
  if (!p?.sub || p.token_use !== 'id' || !(Array.isArray(groups)?groups:String(groups||'').split(/[\s,\[\]"]/)).includes('Admins'))
    fail(403,'Administrator access required.');
  return p.sub;
};
export function createMembership({db,sendEmail,otpSecret,indexSecret=otpSecret,clock=()=>Date.now(),randomHex=()=>randomBytes(4).toString('hex').toUpperCase(),otpCode=()=>String(randomInt(0,1e6)).padStart(6,'0')}) {
  const {get, tx, query, list} = db;
  const stamp = () => iso(clock());
  const sign = x => {
    if (!otpSecret || otpSecret.length < 32) fail(503,'Email verification is not configured.');
    return createHmac('sha256',otpSecret).update(x).digest('hex');
  };
  const lookup = x => {
    if (!indexSecret || indexSecret.length < 32) fail(503,'Membership indexing is not configured.');
    return createHmac('sha256',indexSecret).update(x).digest('hex');
  };
  const settings = async () => (await get('SETTINGS','CONFIG')) || defaults;
  const audited = (id, actor, action, before, after, remarks, now) => rec('AUDIT#'+id,now+'#'+randomUUID(),{actor,action,before,after,remarks,at:now});
  const getPerson = uuid => get('MEM#'+uuid,'IDENTITY');
  const getApplication = ref => get('APP#'+ref,'RECORD');
  const memberById = id => get('ID#'+id,'UNIQUE');
  const memberByStudent = n => get('STUDENT#'+n,'UNIQUE');
  const targetTerm = (uuid,ay) => get('MEM#'+uuid,datePK(ay));
  const settingsOut = (s,now) => ({open:!!canApply(s,now),paymentReady:hasPaymentDetails(s),academicYear:s.academicYear, eligiblePrograms:s.eligiblePrograms,
    yearLevels:s.yearLevels,contactEmail:s.contactEmail,privacyNotice:s.privacyNotice,announcement:s.announcement,
    studentEmailDomain:s.studentEmailDomain, eligibilityRequirements:s.eligibilityRequirements||''});
  const stableTx = async ops => {
    try {await tx(ops);} catch (e) {if(errorConflict(e)) fail(409,statusMsg); throw e;}
  };
  async function pages(getPage,opts={}) {
    const rows=[];
    let cursor;
    do {
      const p = await getPage({...opts,cursor,limit:100});
      rows.push(...p.items);
      cursor=p.cursor;
      if (rows.length>10000) fail(503,'This report is too large. Contact a site administrator.');
    } while(cursor);
    return rows;
  }
  async function guard(key,bucket,limit) {
    const epoch = Math.floor(clock()/1000);
    const start = epoch-epoch%bucket;
    for(let i=0;i<3;i++){
      const pk='RATE#'+sign(key);
      const s=String(start);
      const prev=await get(pk,s);
      if((prev?.count||0)>=limit)fail(429,'Too many attempts. Wait before trying again.');
      try{await tx([prev?put(next(prev,{count:prev.count+1}),prev):put(rec(pk,s,{count:1,expiresAt:start+bucket*2}))]);return;}
      catch(e){if(!errorConflict(e))throw e;}
    }
    fail(429,'Too many simultaneous requests. Wait and retry.');
  }
  async function start(b,ip,token) {
    const s=await settings();
    const purpose=str(b.purpose);
    const address=email(b.email);
    const now=stamp();
    if (!['apply','member','track','personal'].includes(purpose)||!validEmail(address))fail(400,'Enter a valid email address.');
    let parent;
    if(purpose==='apply'){
      if(!canApply(s,now))fail(403,'Membership applications are closed.');
      if(address.split('@')[1]!==s.studentEmailDomain)fail(400,'Use your CDM institutional email.');
    }
    if(purpose==='personal')parent=await session(token,['apply','member']);
    await guard('start-ip:'+ip,900,20);
    await guard('start-email:'+address,900,4);
    const challengeId=randomUUID(), code=otpCode();
    const item=rec('OTP#'+challengeId,'CODE',{purpose,email:address,membershipId:upper(b.membershipId),attempts:0,
      digest:sign(challengeId+':'+code),expiresAt:Math.floor(clock()/1000)+600,parentKey:parent?.pk});
    await tx([put(item)]);
    const msg=mail(challengeId,address,'Your membership verification code',['Your verification code is '+code+'.','It expires in 10 minutes. If you did not request this code, ignore this email.'],now);
    try{await sendEmail(msg);}catch(e){
      await tx([{del:{pk:item.pk,sk:item.sk},old:0}]).catch(()=>{});
      fail(503,'Verification email could not be sent. Try again later.');
    }
    return {challengeId};
  }
  async function confirm(b,ip) {
    await guard('confirm-ip:'+ip,900,40);
    const id=str(b.challengeId), code=str(b.code);
    const key='OTP#'+id, c=await get(key,'CODE'), now=Math.floor(clock()/1000);
    if(!c||c.expiresAt<=now||c.attempts>=5||!/^\d{6}$/.test(code)) fail(400,'Invalid or expired verification code.');
    const valid=timingSafeEqual(Buffer.from(sign(id+':'+code),'hex'),Buffer.from(c.digest,'hex'));
    if (!valid) {
      await stableTx([put(next(c,{attempts:c.attempts+1}),c)]);
      fail(400,'Invalid or expired verification code.');
    }
    if(c.purpose==='personal'){
      const parent=await get(c.parentKey,'SESSION');
      if(!parent||parent.expiresAt<=now) fail(401,'Verify your primary email again.');
      await stableTx([{del:{pk:c.pk,sk:c.sk},old:c.rev},put(next(parent,{verifiedPersonal:c.email}),parent)]);
      return {personalVerified:true};
    }
    const sessionToken=randomBytes(32).toString('base64url');
    await stableTx([{del:{pk:c.pk,sk:c.sk},old:c.rev},
      put(rec('SESSION#'+sign(sessionToken),'SESSION',{purpose:c.purpose,email:c.email,membershipId:c.membershipId,expiresAt:now+1800}))]);
    return {sessionToken};
  }
  async function session(value,purposes){
    if(!/^[\w-]{43}$/.test(value))fail(401,'Verify your email first.');
    const s=await get('SESSION#'+sign(value),'SESSION');
    if(!s||s.expiresAt<=Math.floor(clock()/1000)||!purposes.includes(s.purpose)) fail(401,'Verify your email again.');
    return s;
  }
  async function owner(s){
    const r=await get('EMAIL#'+lookup(s.email),'UNIQUE');
    const m=r&&await getPerson(r.uuid);
    if(!m||(s.membershipId&&s.membershipId!==m.membershipId))fail(404,'No matching membership found. Contact the organization if you lost access.');
    return m;
  }
  async function terms(uuid) { return pages(o=>query('MEM#'+uuid,o),{prefix:'TERM#'}); }
  async function overview(m,s,now){
    const list=await terms(m.uuid);
    const latest=list.at(-1), today=jsDay(now);
    const live=list.filter(t=>t.validFrom<=today&&t.validTo>=today).at(-1);
    const target=list.find(t=>t.academicYear===s.academicYear);
    const eligible=!!(latest&&canApply(s,now)&&!target&&!activeStates.has(m.restriction)&&yr(s.academicYear)>yr(latest.academicYear));
    return {member:{...pack(m),status:current(m,live,now)},membership:target||live||latest?effectiveTerm(target||live||latest,now):null,
      eligibility:{renewal:eligible&&yr(s.academicYear)===yr(latest.academicYear)+1&&(!s.renewalDeadline||s.renewalDeadline>now),reactivation:eligible&&yr(s.academicYear)>yr(latest.academicYear)+1}};
  }
  function ack(a,s,now){
    const p=a.paymentSnapshot;
    return mail(a.reference+'-received',a.institutionalEmail,'Membership application received',[
      'Hi '+a.firstName+',','Application reference: '+a.reference,'Academic year: '+a.academicYear,
      p.fee===undefined?'':'Membership fee: PHP '+Number(p.fee).toFixed(2),
      p.mobileNumber?'GCash: '+p.accountName+' · '+p.mobileNumber:'',
      p.instructions,p.formUrl?'Send proof through the official form: '+p.formUrl:'',
      'Payment is checked manually. You are not an official member until an administrator approves the application.',...contact(s)
    ],now);
  }
  function approvedMail(a,m,t,s,now,id){
    const c=s.community||{};
    return mail(id||a.reference+'-approved',m.institutionalEmail,typeNames[a.type]+' approved',[
      'Hi '+m.firstName+' '+m.lastName+',','Your permanent Membership ID: '+m.membershipId,
      'Academic year: '+t.academicYear+' · Joined: '+m.joiningAcademicYear,
      'Approved: '+t.approvedAt.slice(0,10)+' · Valid '+t.validFrom+' to '+t.validTo+'.',
      a.type==='new'?'Welcome to the group!':'Your permanent Membership ID has not changed.',
      'Wait until your membership is active before using member-only community access.',
      c.messenger&&'Group chat: '+c.messenger,c.discord&&'Discord: '+c.discord,
      c.facebook&&'Facebook: '+c.facebook,c.website&&'Website: '+c.website,c.guidelines,...contact(s)
    ],now);
  }
  async function application(b,sess,actor){
    const now=stamp(), s=await settings(), type=str(b.type);
    if(!Object.hasOwn(typeNames,type))fail(400,'Select a valid application type.');
    if(!actor&&!canApply(s,now))fail(403,'Membership applications are closed.');
    if(!s.academicYear||!day(s.validFrom)||!day(s.validTo))fail(409,'Set up the academic year before accepting members.');
    if(!actor&&b.privacyAccepted!==true)fail(400,'Acknowledge the privacy notice.');
    const data=identity(b,s,now);
    const student=await memberByStudent(data.studentNumber);
    let m;
    if(actor){
      m=student&&await getPerson(student.uuid);
      if(!!m !== (type!=='new'))fail(409,'Check applicant identity and registration type.');
      if(m&&(m.institutionalEmail!==data.institutionalEmail||m.studentNumber!==data.studentNumber))fail(409,'Resolve the identity conflict before registering.');
    }else if(type==='new'){
      if(sess.purpose!=='apply'||sess.email!==data.institutionalEmail)fail(401,'Verify ownership of your institutional email.');
    }else{
      if(sess.purpose!=='member')fail(401,'Verify your membership email.');
      m=await owner(sess);
      if(m.studentNumber!==data.studentNumber||m.institutionalEmail!==data.institutionalEmail)fail(400,'Ask an administrator to correct your student number or school email.');
    }
    if(m&&!actor&&!(await overview(m,s,now)).eligibility[type])fail(409,'You are not eligible for this application type or academic year.');
    if(m&&actor&&activeStates.has(m.restriction))fail(409,'Resolve this membership restriction first.');
    if(!m&&student)fail(409,'An existing account matches this registration. Use renewal, reactivation, or contact the organization.');
    const key='APPTERM#'+s.academicYear;
    const sk='STUDENT#'+data.studentNumber;
    const existing=await get(key,sk);
    if(existing){
      const a=await getApplication(existing.reference);
      if(!actor&&a&&a.type===type&&(sess.email===a.institutionalEmail || (sess.email===m?.verifiedPersonal && m.uuid===a.memberUuid))) {
        if(a.status==='requires_correction'){
          const a2=next(a,{...data,verifiedPersonal:sess.verifiedPersonal===data.personalEmail?data.personalEmail:(m?.verifiedPersonal===data.personalEmail?data.personalEmail:''),
            status:'under_review',publicNote:'',updatedAt:now});
          await stableTx([put(a2,a),put(audited(a.reference,'APPLICANT','corrected',a.status,a2.status,'',now))]);
          return {application:publicApp(a2),payment:a2.paymentSnapshot};
        }
        return {application:publicApp(a),payment:a.paymentSnapshot};
      }
      fail(409,'An application already exists for this academic year.');
    }
    const ref='APP-'+randomBytes(9).toString('hex').toUpperCase(), snapshot=payment(s,type);
    const a=rec('APP#'+ref,'RECORD',{reference:ref,...data,memberUuid:m?.uuid||null,type,academicYear:s.academicYear,
      status:'awaiting_payment',paymentStatus:'unverified',paymentSnapshot:snapshot,
      validFrom:s.validFrom,validTo:s.validTo,submittedAt:now,updatedAt:now,
      verifiedPersonal:sess?.verifiedPersonal===data.personalEmail?data.personalEmail:(m?.verifiedPersonal===data.personalEmail?data.personalEmail:''),
      privacyAcceptedAt:actor?null:now,privacyNoticeFingerprint:actor?null:sign(s.privacyNotice),manual:!!actor,ix:'APPLICATIONS',ixSort:now+'#'+ref});
    const ops=[put(a),put(rec(key,sk,{reference:ref})),put(rec('APPLICATION_EMAIL#'+lookup(data.institutionalEmail),now+'#'+ref,{reference:ref})),put(audited(ref,actor||'APPLICANT','submitted',null,a.status,actor?str(b.reason,800):'',now))];
    if(!actor)ops.push({check:{pk:s.pk,sk:s.sk},old:s.rev},put(ack(a,s,now)));
    try{await tx(ops);}catch(e){
      if(!errorConflict(e))throw e;
      const hit=await get(key,sk);
      if(!actor&&hit){const oldA=await getApplication(hit.reference);if(oldA?.type===type&&(oldA.institutionalEmail===sess.email || (m?.verifiedPersonal===sess.email && m.uuid===oldA.memberUuid)))return {application:publicApp(oldA),payment:oldA.paymentSnapshot};}
      fail(409,statusMsg);
    }
    return actor ? {application:a} : {application:publicApp(a),payment:snapshot};
  }
  async function approve(a,b,actor,{noEmail=false}={}){
    if(a.status==='approved')return a;
    if(terminal.has(a.status)||['requires_correction','on_hold'].includes(a.status)||!['verified','waived'].includes(a.paymentStatus))
      fail(409,'Verify payment or record a waiver, and resolve corrections before approval.');
    const s=await settings(), now=stamp();
    for(let trial=0;trial<10;trial++){
      let m=a.memberUuid&&await getPerson(a.memberUuid);
      if(a.memberUuid&&(!m||activeStates.has(m.restriction)||m.studentNumber!==a.studentNumber||m.institutionalEmail!==a.institutionalEmail))
        fail(409,'Resolve the member identity or restriction first.');
      const newM=!m;
      const data=Object.fromEntries(['studentNumber','firstName','middleName','lastName','birthdate','program','yearLevel','institutionalEmail','personalEmail','verifiedPersonal'].map(k=>[k,a[k]]));
      const rid = newM ? randomHex() : m.randomHex;
      if(newM&&!/^[0-9A-F]{8}$/.test(rid))fail(500,'Could not generate membership identifier.');
      const uid=newM?randomUUID():m.uuid;
      const prev=m;
      const mId=newM?s.prefix+'-'+rid+yearHex(a.academicYear):m.membershipId;
      m=newM?rec('MEM#'+uid,'IDENTITY',{...data,uuid:uid,membershipId:mId,randomHex:rid,
        joiningAcademicYear:a.academicYear,createdAt:now,updatedAt:now,firstApprovalAt:now,restriction:null,ix:'MEMBERS',ixSort:now+'#'+uid}):
        next(m,{...data,updatedAt:now});
      const t=rec('MEM#'+uid,datePK(a.academicYear),{uuid:uid,membershipId:mId,academicYear:a.academicYear,program:a.program,yearLevel:a.yearLevel,type:a.type,
        validFrom:a.validFrom,validTo:a.validTo,paymentStatus:a.paymentStatus,transactionRef:a.transactionRef||null,
        status:'approved',approvedAt:now,approvedBy:actor,reference:a.reference,ix:'ROSTER#'+a.academicYear,ixSort:now+'#'+uid});
      const app=next(a,{status:'approved',memberUuid:uid,membershipId:mId,approvedAt:now,approvedBy:actor,updatedAt:now});
      const ops=[put(app,a),put(m,prev),put(t),
        put(audited(a.reference,actor,'approved',a.status,'approved',detail(b.remarks),now)),
        put(audited(uid,actor,a.type,null,'approved',detail(b.remarks),now))];
      if(!noEmail)ops.push(put(approvedMail(a,m,t,s,now)));
      if(newM)ops.push(...[['HEX#'+rid,'UNIQUE'],['ID#'+mId,'UNIQUE'],['STUDENT#'+a.studentNumber,'UNIQUE'],['EMAIL#'+lookup(a.institutionalEmail),'UNIQUE']].map(([pk,sk])=>put(rec(pk,sk,{uuid:uid}))));
      if(a.verifiedPersonal&&a.verifiedPersonal!==a.institutionalEmail&&a.verifiedPersonal!==prev?.verifiedPersonal)
        ops.push(put(rec('EMAIL#'+lookup(a.verifiedPersonal),'UNIQUE',{uuid:uid})));
      if(prev?.verifiedPersonal&&prev.verifiedPersonal!==m.verifiedPersonal&&prev.verifiedPersonal!==prev.institutionalEmail)
        ops.push({del:{pk:'EMAIL#'+lookup(prev.verifiedPersonal),sk:'UNIQUE'},old:0});
      try { await tx(ops); return app; }
      catch(e){
        if(!errorConflict(e))throw e;
        const refreshed=await getApplication(a.reference);
        if(refreshed?.status==='approved')return refreshed;
        if(refreshed?.rev!==a.rev)fail(409,statusMsg);
        if(newM && (await get('HEX#'+rid,'UNIQUE')||await memberById(mId)))continue;
        fail(409,'Conflicting identity, membership year or application update. No approval was saved.');
      }
    }
    fail(503,'ID assignment is temporarily busy. Retry approval.');
  }
  async function applicationAction(a,b,actor,extra={}){
    const action=str(b.action), now=stamp(), s=await settings();
    if(action==='approve')return approve(a,b,actor,extra);
    if(action==='resend'){
      if(a.status!=='approved')fail(409,'Only approved membership confirmations can be resent.');
      const m=await getPerson(a.memberUuid), t=m&&await targetTerm(m.uuid,a.academicYear);
      if(!m||!t)fail(409,'Membership record is unavailable.');
      if(activeStates.has(m.restriction))fail(409,'Resolve the member restriction first.');
      const why=requireNote(b), useFallback=b.useVerifiedPersonal===true;
      if(useFallback&&!m.verifiedPersonal)fail(409,'No verified personal email is on this membership.');
      await guard('resend:'+a.reference,60,1);
      const job=approvedMail(a,m,t,s,now,randomUUID());
      if(useFallback)job.to=m.verifiedPersonal;
      await stableTx([put(job),put(audited(a.reference,actor,useFallback?'resend_to_verified_fallback':'resend',a.status,a.status,why,now))]);
      return a;
    }
    if(terminal.has(a.status))fail(409,'This application is already closed.');
    const r=requireNote(b), d={updatedAt:now}, ops=[];
    const reservedRef=a.transactionRef;
    if(action==='verify'){
      const reference=upper(b.transactionRef).replace(/[\s-]/g,'');
      if(!/^[A-Z0-9]{6,45}$/.test(reference))fail(400,'Enter a valid GCash transaction reference.');
      if(a.paymentStatus==='verified'&&reservedRef===reference)return a;
      if(reservedRef&&reservedRef!==reference)fail(409,'Reject the previous payment before using a different transaction.');
      ops.push(put(rec('PAYMENT#'+reference,'UNIQUE',{reference:a.reference})));
      d.paymentStatus='verified'; d.transactionRef=reference;
      d.status=a.status==='requires_correction'?a.status:'under_review';
    }else if(action==='waive'||action==='reject_payment'){
      if(reservedRef)ops.push({del:{pk:'PAYMENT#'+reservedRef,sk:'UNIQUE'},old:0});
      d.paymentStatus=action==='waive'?'waived':'rejected';d.transactionRef=null;
      d.status=a.status==='requires_correction'?a.status:action==='waive'?'under_review':'awaiting_payment';
    }else if(['review','hold','correct','decline','withdraw'].includes(action)){
      d.status={review:'under_review',hold:'on_hold',correct:'requires_correction',decline:'declined',withdraw:'withdrawn'}[action];
      if(a.status==='requires_correction'&&['review','hold'].includes(action))fail(409,'Wait for the applicant’s correction.');
      if(['correct','decline'].includes(action)){
        d.publicNote=str(b.publicNote,800) || (action==='correct'?'Check your application details and submit the corrected form.':'Contact the organization if you have questions.');
        const subject=action==='correct'?'Membership application needs a correction':'Membership application decision';
        ops.push(put(mail(randomUUID(),a.institutionalEmail,subject,['Application: '+a.reference,d.publicNote,...contact(s)],now)));
      }
    }else fail(400,'Unknown application action.');
    const updated=next(a,d);
    try { await tx([put(updated,a),...ops,put(audited(a.reference,actor,action,
      {status:a.status,paymentStatus:a.paymentStatus},{status:updated.status,paymentStatus:updated.paymentStatus},r,now))]); }
    catch(e){if(errorConflict(e)&&action==='verify')fail(409,'The transaction reference is already used, or the application changed.');if(errorConflict(e))fail(409,statusMsg);throw e;}
    return updated;
  }
  async function manual(b,actor){
    const s=await settings();
    if(normalizedAy(b.academicYear)!==s.academicYear)fail(400,'Use the configured recruitment academic year.');
    if(!['verified','waived'].includes(b.paymentStatus))fail(400,'Verify payment or document a payment waiver.');
    const remarks=requireNote(b);
    if(b.paymentStatus==='verified'&&!/^[A-Z0-9]{6,45}$/.test(upper(b.transactionRef).replace(/[\s-]/g,''))) fail(400,'Enter a valid GCash transaction reference.');
    const existing=await get('APPTERM#'+s.academicYear,'STUDENT#'+studentNo(b.studentNumber));
    let app=existing&&await getApplication(existing.reference);
    if(app?.status==='approved'){
      if(!app.manual || app.institutionalEmail!==email(b.institutionalEmail))fail(409,'Review the existing approved application.');
      return app;
    }
    const hit=await memberByStudent(studentNo(b.studentNumber));
    let type='new';
    if(hit){
      const history=await terms(hit.uuid), latest=history.at(-1);
      if(latest&&yr(latest.academicYear)>=yr(s.academicYear))fail(409,'Membership already exists for that academic year.');
      type=latest&&yr(s.academicYear)===yr(latest.academicYear)+1?'renewal':'reactivation';
    }
    if(app&&(!app.manual || app.institutionalEmail!==email(b.institutionalEmail)))fail(409,'Review the existing application instead.');
    if(!app) {
      const out=await application({...b,type},null,actor);
      app=out.application;
    }
    if(app.paymentStatus!==b.paymentStatus)app=await applicationAction(app,{action:b.paymentStatus==='verified'?'verify':'waive',transactionRef:b.transactionRef,remarks},actor);
    return approve(app,{remarks},actor,{noEmail:b.sendEmail===false});
  }
  async function memberAction(m,b,actor){
    const action=str(b.action), remarks=requireNote(b), now=stamp();
    if(action==='resend'){
      const t=(await terms(m.uuid)).at(-1);
      if(!t?.reference)fail(409,'No confirmation is available for this historical term.');
      const a=await getApplication(t.reference);
      if(!a)fail(409,'No confirmation is available for this term.');
      return applicationAction(a,{action,remarks,useVerifiedPersonal:b.useVerifiedPersonal===true},actor);
    }
    const ops=[];
    let change={updatedAt:now};
    if(['suspend','revoke','alumni','reinstate'].includes(action)){
      change.restriction={suspend:'suspended',revoke:'revoked',alumni:'alumni',reinstate:null}[action];
    }else if(action==='update'||action==='recover'){
      const s=await settings();
      const nextData=identity({...m,...Object.fromEntries(['firstName','middleName','lastName','birthdate','program','yearLevel','personalEmail',...(action==='recover'?['institutionalEmail']:[])].filter(k=>Object.hasOwn(b,k)).map(k=>[k,b[k]]))},s,now);
      if(action==='recover'){
        if(b.identityChecked!==true)fail(400,'Document the manual identity check before recovering an email.');
        if(nextData.institutionalEmail===m.institutionalEmail)fail(400,'Enter the verified replacement school email.');
        ops.push(put(rec('EMAIL#'+lookup(nextData.institutionalEmail),'UNIQUE',{uuid:m.uuid})),{del:{pk:'EMAIL#'+lookup(m.institutionalEmail),sk:'UNIQUE'},old:0});
        change.verifiedPersonal='';
      }
      if(m.verifiedPersonal&&(nextData.personalEmail!==m.verifiedPersonal||action==='recover')){
        if(m.verifiedPersonal!==m.institutionalEmail)ops.push({del:{pk:'EMAIL#'+lookup(m.verifiedPersonal),sk:'UNIQUE'},old:0});
        change.verifiedPersonal='';
      }
      change={...change,...nextData};
    }else fail(400,'Unknown member action.');
    const result=next(m,change);
    await stableTx([put(result,m),...ops,put(audited(m.uuid,actor,action,m.restriction,result.restriction,remarks,now))]);
    return result;
  }
  async function track(sess){
    if(sess.purpose==='member'&&sess.membershipId)await owner(sess);
    const x=await get('EMAIL#'+lookup(sess.email),'UNIQUE');
    const mine=await pages(o=>query('APPLICATION_EMAIL#'+lookup(sess.email),o));
    let more=[];
    if(x){
      const mem=await getPerson(x.uuid);
      if(mem&&mem.institutionalEmail!==sess.email)more=await pages(o=>query('APPLICATION_EMAIL#'+lookup(mem.institutionalEmail),o));
    }
    const rows=await Promise.all([...new Set([...mine,...more].map(x=>x.reference))].map(getApplication));
    return rows.filter(a=>a&&(a.institutionalEmail===sess.email||a.memberUuid===x?.uuid)).map(publicApp).sort((a,b)=>b.submittedAt.localeCompare(a.submittedAt));
  }
  const audit = id=>pages(o=>query('AUDIT#'+id,o));
  async function analytics(s,ay,now){
    if(!ay)ay=s.academicYear;
    if(!ay)return {};
    yearHex(ay);
    const [members,roster,apps,currentRoster,last,previousCurrent]=await Promise.all([
      pages(o=>list('MEMBERS',o)),pages(o=>list('ROSTER#'+ay,o)),pages(o=>list('APPLICATIONS',o)),
      ay===s.academicYear?null:pages(o=>list('ROSTER#'+s.academicYear,o)),
      pages(o=>list('ROSTER#'+(yr(ay)-1)+'-'+yr(ay),o)),
      s.academicYear&&ay!==s.academicYear?pages(o=>list('ROSTER#'+(yr(s.academicYear)-1)+'-'+yr(s.academicYear),o)):null
    ]);
    const today=jsDay(now), memberMap=new Map(members.map(m=>[m.uuid,m]));
    const live=new Set([...(currentRoster||roster),...(previousCurrent||last)].filter(t=>t.validFrom<=today&&t.validTo>=today&&memberMap.has(t.uuid)&&!activeStates.has(memberMap.get(t.uuid).restriction)).map(t=>t.uuid));
    const a=apps.filter(x=>x.academicYear===ay);
    const byProgram=Object.create(null),byYearLevel=Object.create(null);
    for(const t of roster){byProgram[t.program]=(Object.hasOwn(byProgram,t.program)?byProgram[t.program]:0)+1;byYearLevel[t.yearLevel]=(Object.hasOwn(byYearLevel,t.yearLevel)?byYearLevel[t.yearLevel]:0)+1;}
    const before=new Set(last.map(t=>t.uuid)), retained=roster.filter(t=>before.has(t.uuid)).length;
    return {academicYear:ay,totalHistorical:members.length,currentActive:live.size,
      newlyRegistered:roster.filter(t=>t.type==='new').length,renewed:roster.filter(t=>t.type==='renewal').length,
      reactivated:roster.filter(t=>t.type==='reactivation').length,expired:roster.filter(t=>t.validTo<today).length,
      inactive:members.filter(m=>!live.has(m.uuid)&&!activeStates.has(m.restriction)).length,
      suspended:members.filter(m=>m.restriction==='suspended').length,alumni:members.filter(m=>m.restriction==='alumni').length,
      revoked:members.filter(m=>m.restriction==='revoked').length,totalApplications:a.length,
      pendingApplications:a.filter(x=>!terminal.has(x.status)).length,awaitingPaymentVerification:a.filter(x=>!terminal.has(x.status)&&!['verified','waived'].includes(x.paymentStatus)).length,
      approvedApplications:a.filter(x=>x.status==='approved').length,declinedApplications:a.filter(x=>x.status==='declined').length,
      conversionRate:a.length?a.filter(x=>x.status==='approved').length/a.length:null,
      renewalRate:last.length?roster.filter(t=>t.type==='renewal'&&before.has(t.uuid)).length/last.length:null,
      retentionRate:last.length?retained/last.length:null,growth:last.length?(roster.length-last.length)/last.length:null,byProgram,byYearLevel};
  }
  async function route(e){
    const path=(e.rawPath||e.path||'/').replace(/\/$/,'');
    const method=e.requestContext?.http?.method||e.httpMethod||'GET';
    const b=e.body?parseBody(e):{};
    const headers=Object.fromEntries(Object.entries(e.headers||{}).map(([k,v])=>[k.toLowerCase(),v]));
    const token=(headers.authorization||'').replace(/^Bearer /i,'');
    const params=e.queryStringParameters||{};
    const ip=e.requestContext?.http?.sourceIp||'unknown';
    const now=stamp();
    if(path==='/membership/settings'&&method==='GET')return settingsOut(await settings(),now);
    if(path==='/membership/verification/start'&&method==='POST')return start(b,ip,token);
    if(path==='/membership/verification/confirm'&&method==='POST')return confirm(b,ip);
    if(path==='/membership/applications'&&method==='POST')return application(b,await session(token,['apply','member']));
    if(path==='/membership/my-membership'&&method==='GET')return overview(await owner(await session(token,['member'])),await settings(),now);
    if(path==='/membership/my-applications'&&method==='GET')return {applications:await track(await session(token,['track','apply','member']))};
    if(!path.startsWith('/admin/membership/'))fail(404,'Not found.');
    const actor=adminActor(e);
    const section=path.replace('/admin/membership/','').split('/');
    if(section[0]==='settings'&&section.length===1){
      const existing=await settings();
      if(method==='GET')return {settings:pack(existing)};
      if(method==='PUT'){
        const data=config(b);
        const updated=existing.pk?next(existing,data):rec('SETTINGS','CONFIG',data);
        await stableTx([put(updated,existing.pk?existing:null),put(audited('SETTINGS',actor,'settings_updated',{open:existing.open,academicYear:existing.academicYear},
          {open:data.open,academicYear:data.academicYear,paymentDestinationChanged:existing.payment?.mobileNumber!==data.payment.mobileNumber||existing.payment?.accountName!==data.payment.accountName||existing.payment?.qrUrl!==data.payment.qrUrl,
            paymentConfigChanged:JSON.stringify(existing.payment)!==JSON.stringify(data.payment),
            invitationChanged:existing.community?.discord!==data.community.discord||existing.community?.messenger!==data.community.messenger},'',now))]);
        return {settings:pack(updated)};
      }
    }
    if(section[0]==='applications'){
      if(section.length===1&&method==='GET'){
        const status=str(params.status), q=str(params.q).toLowerCase(), type=str(params.type);
        const p=await list('APPLICATIONS',{limit:40,cursor:params.cursor,desc:true});
        return {applications:p.items.filter(a=>(!status||a.status===status)&&(!type||a.type===type)&&(!q||[a.reference,a.firstName+' '+a.lastName,a.studentNumber,a.institutionalEmail].some(v=>v?.toLowerCase().includes(q)))).map(pack),cursor:p.cursor};
      }
      if(section[1]){
        const a=await getApplication(upper(section[1]));
        if(!a)fail(404,'Application not found.');
        if(section.length===2&&method==='GET')return {application:pack(a),history:(await audit(a.reference)).map(pack)};
        if(section.length===3&&section[2]==='action'&&method==='POST')return {application:pack(await applicationAction(a,b,actor))};
      }
    }
    if(section[0]==='members'){
      if(section.length===1&&method==='POST')return {application:pack(await manual(b,actor))};
      if(section.length===1&&method==='GET'){
        const q=str(params.q), ay=normalizedAy(params.academicYear), s=await settings();
        const p=await list(ay?'ROSTER#'+ay:'MEMBERS',{limit:36,cursor:params.cursor,desc:true});
        const rows=ay?await Promise.all(p.items.map(async t=>({person:await getPerson(t.uuid),term:t}))):
          p.items.map(person=>({person,term:null}));
        let candidates=rows.filter(x=>x.person);
        if(q){
          let exact=await memberById(upper(q));
          if(!exact&&validEmail(email(q)))exact=await get('EMAIL#'+lookup(email(q)),'UNIQUE');
          if(!exact)exact=await memberByStudent(studentNo(q));
          if(exact){const m=await getPerson(exact.uuid), t=ay?await targetTerm(exact.uuid,ay):null;candidates=m&&(!ay||t)?[{person:m,term:t}]:[];p.cursor=null;}
          else candidates=candidates.filter(({person:m})=>[m.firstName+' '+m.lastName,m.institutionalEmail,m.personalEmail,m.studentNumber,m.membershipId].some(v=>v?.toLowerCase().includes(q.toLowerCase())));
        }
        const listRows=await Promise.all(candidates.map(async ({person:m,term:t})=>{
          const ov=await overview(m,s,now);
          return {...pack(m),program:t?.program||m.program,yearLevel:t?.yearLevel||m.yearLevel,
            status:ov.member.status,academicYear:t?.academicYear||ov.membership?.academicYear};
        }));
        return {members:listRows.filter(m=>['program','yearLevel','status'].every(k=>!params[k]||str(params[k]).toLowerCase()===String(m[k]).toLowerCase())),cursor:p.cursor};
      }
      if(section[1]){
        const m=await getPerson(section[1]);
        if(!m)fail(404,'Member not found.');
        if(section.length===2&&method==='GET'){
          const ov=await overview(m,await settings(),now);
          return {member:ov.member,memberships:(await terms(m.uuid)).map(t=>effectiveTerm(t,now)),history:(await audit(m.uuid)).map(pack)};
        }
        if(section.length===3&&section[2]==='action'&&method==='POST')return {member:pack(await memberAction(m,b,actor))};
      }
    }
    if(section[0]==='analytics'&&section.length===1&&method==='GET')return {analytics:await analytics(await settings(),normalizedAy(params.academicYear),now)};
    fail(404,'Not found.');
  }
  return route;
}
function parseBody(event){
  try{
    const text=event.isBase64Encoded?Buffer.from(event.body,'base64').toString():event.body;
    if(Buffer.byteLength(text)>20000)fail(413,'Request too large.');
    const b=JSON.parse(text);
    if(!b||typeof b!=='object'||Array.isArray(b))fail(400,'Invalid request.');
    return b;
  }catch(e){if(e instanceof Problem)throw e;fail(400,'Invalid JSON.');}
}
