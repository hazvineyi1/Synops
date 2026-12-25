import { describe,it,expect } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { createMrbAuthLimiters } from "./mrbAuthLimiters";
describe("MRB shared connection authentication",()=>{
  it("preserves sign-ins on shared wifi, but limits failed credentials and recovery",async()=>{
    const app=express();app.use(express.json());
    const limits=createMrbAuthLimiters();
    app.use("/api/auth",limits.address,limits.login,limits.recovery,limits.other);
    app.get("/api/auth/me",(_q,r)=>r.json({ok:true}));
    app.post("/api/auth/login",(q,r)=>r.status(q.body.password==="correct"?200:401).json({ok:true}));
    app.post("/api/auth/forgot-password",(_q,r)=>r.json({ok:true}));
    const server:Server=await new Promise(resolve=>{const s=app.listen(0,"127.0.0.1",()=>resolve(s));});
    try{
      const address=server.address();if(!address||typeof address==="string")throw Error("no port");
      const base="http://127.0.0.1:"+address.port+"/api/auth";
      const post=async(path:string,body:object)=>(await fetch(base+path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)})).status;
      for(let i=0;i<45;i++)expect((await fetch(base+"/me")).status).toBe(200);
      for(let i=0;i<40;i++)expect(await post("/login",{email:"same@example.invalid",password:"correct"})).toBe(200);
      for(let i=0;i<10;i++)expect(await post("/login",{email:"blocked@example.invalid",password:"wrong"})).toBe(401);
      expect(await post("/login",{email:" BLOCKED@example.invalid ",password:"wrong"})).toBe(429);
      expect(await post("/login",{email:"another@example.invalid",password:"correct"})).toBe(200);
      for(let i=0;i<5;i++)expect(await post("/forgot-password",{email:"recovery@example.invalid"})).toBe(200);
      expect(await post("/forgot-password",{email:"recovery@example.invalid"})).toBe(429);
      expect(await post("/forgot-password",{email:"different@example.invalid"})).toBe(200);
      expect((await fetch(base+"/me")).status).toBe(200);
    }finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}
  });
});
