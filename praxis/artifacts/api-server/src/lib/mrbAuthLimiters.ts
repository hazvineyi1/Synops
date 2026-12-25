import rateLimit from "express-rate-limit";
import type { Request } from "express";
import { createHash } from "node:crypto";

/** MRB workshops share a public address. Read-only session checks must not spend
 * password-attempt quota. Real failed sign-ins are limited by email and address,
 * with an address-wide hard ceiling against account spraying. Recovery sends
 * remain limited even when their generic response is successful. */
export function createMrbAuthLimiters() {
  const common = {windowMs:15*60*1000, standardHeaders:"draft-7" as const, legacyHeaders:false,
    message:{error:"Too many attempts. Please wait a few minutes and try again."}};
  const isPassive=(r:Request)=> r.method==="GET" || (r.method==="POST" && r.path==="/logout");
  const isLogin=(r:Request)=> r.method==="POST" && r.path==="/login";
  const isRecovery=(r:Request)=>r.method==="POST" && r.path==="/forgot-password";
  const accountKey=(r:Request)=>{
    const e=typeof r.body?.email==="string"?r.body.email.trim().toLowerCase().slice(0,254):"";
    return createHash("sha256").update((r.ip??"unknown")+"\0"+e).digest("hex");
  };
  return {
    address:rateLimit({...common,limit:600,skip:isPassive}),
    login:rateLimit({...common,limit:10,skip:r=>!isLogin(r),keyGenerator:accountKey,skipSuccessfulRequests:true}),
    recovery:rateLimit({...common,limit:5,skip:r=>!isRecovery(r),keyGenerator:accountKey}),
    other:rateLimit({...common,limit:60,skip:r=>isPassive(r)||isLogin(r)||isRecovery(r)}),
  };
}
