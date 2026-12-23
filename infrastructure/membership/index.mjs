import * as db from './aws.mjs';
import { createMembership, Problem } from './core.mjs';

const route = createMembership({db,sendEmail:db.sendEmail,otpSecret:process.env.OTP_SECRET,indexSecret:process.env.INDEX_SECRET||""});
const headers = {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
export async function handler(event) {
  try {
    return {statusCode:200,headers,body:JSON.stringify(await route(event))};
  } catch(e) {
    if(e?.status!==400&&!(e instanceof Problem))console.error('Membership request failed',{name:e?.name,requestId:event.requestContext?.requestId});
    return {statusCode:e instanceof Problem?e.status:e?.status===400?400:500,headers,body:JSON.stringify({message:e instanceof Problem||e?.status===400?e.message:'The service could not complete the request. Please try again.'})};
  }
}
