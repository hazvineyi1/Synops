import type { RequestHandler } from "express";
import fs from "node:fs";
import path from "node:path";

/** MRB only: serve pre-compressed, public versioned JS/CSS assets. Never compress
 * account, authentication, reflection or other private API responses. */
export function mrbCompressedAssets(clientDist:string):RequestHandler {
  return (req,res,next) => {
    if(!["GET","HEAD"].includes(req.method) || !/^\/assets\/[A-Za-z0-9_.-]+\.(js|css)$/.test(req.path)) { next(); return; }
    res.vary("Accept-Encoding");
    if(req.headers.range) { next(); return; }
    const original=path.join(clientDist,req.path.slice(1));
    if(!fs.existsSync(original)) { next(); return; }
    const supported:string[]=[];
    if(fs.existsSync(original+".br"))supported.push("br");
    if(fs.existsSync(original+".gz"))supported.push("gzip");
    supported.push("identity");
    const encoding=req.acceptsEncodings(...supported);
    if(!encoding) {res.sendStatus(406);return;}
    if(encoding==="identity") {next();return;}
    const compressed=original+(encoding==="br"?".br":".gz");
    res.type(path.extname(original));
    res.setHeader("Content-Encoding",encoding);
    res.sendFile(compressed,{acceptRanges:false},(err)=>{if(err)next(err);});
  };
}
