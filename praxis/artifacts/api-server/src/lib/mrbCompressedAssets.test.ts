import {afterAll,beforeAll,describe,expect,it} from "vitest";
import express from "express";
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {brotliCompressSync,gzipSync} from "node:zlib";
import type {Server} from "node:http";
import type {AddressInfo} from "node:net";
import {mrbCompressedAssets} from "./mrbCompressedAssets";
const plain="console.log('fictional public asset');\n".repeat(600);
let server:Server,base:string,dir:string;
beforeAll(async()=>{
 dir=mkdtempSync(path.join(tmpdir(),"mrb-asset-qa-"));
 mkdirSync(path.join(dir,"assets"));const f=path.join(dir,"assets","index-test.js");
 writeFileSync(f,plain);writeFileSync(f+".br",brotliCompressSync(plain));writeFileSync(f+".gz",gzipSync(plain));
 const app=express();app.use(mrbCompressedAssets(dir));app.use(express.static(dir));app.get("/api/private",(_q,r)=>r.json({data:"fictional"}));
 await new Promise<void>(r=>{server=app.listen(0,"127.0.0.1",r)});base="http://127.0.0.1:"+(server.address() as AddressInfo).port;
});
afterAll(async()=>{await new Promise<void>(r=>server.close(()=>r()));rmSync(dir,{force:true,recursive:true})});
describe("MRB static asset compression",()=>{
 it.each([["br","br"],["gzip","gzip"],["identity",null],["br;q=0,gzip;q=1","gzip"]])("negotiates %s and serves identical JavaScript",async(header,encoding)=>{
   const r=await fetch(base+"/assets/index-test.js",{headers:{"Accept-Encoding":header!}});
   expect(r.status).toBe(200); expect(r.headers.get("Content-Encoding")).toBe(encoding);
   expect(r.headers.get("Vary")).toContain("Accept-Encoding");expect(r.headers.get("Content-Type")).toContain("javascript");
   expect(await r.text()).toBe(plain);
 });
 it("does not compress private API responses", async()=>{const r=await fetch(base+"/api/private",{headers:{"Accept-Encoding":"br"}});expect(r.headers.get("Content-Encoding")).toBeNull();});
 it("returns headers for a HEAD request and accepts normal caching", async()=>{const r=await fetch(base+"/assets/index-test.js",{method:"HEAD",headers:{"Accept-Encoding":"br"}});expect(r.status).toBe(200);expect(r.headers.get("Content-Encoding")).toBe("br");expect(Number(r.headers.get("Content-Length"))).toBeLessThan(plain.length/10);});
});
