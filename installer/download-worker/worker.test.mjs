import assert from "node:assert/strict";
import test from "node:test";
import worker, {Budget} from "./worker.mjs";

const host = "https://download.subwake.dev/";
const file = "v0.4.5/Subwake-Setup.exe";
function setup(count = 0) {
  const tx = {get: async () => count, put: async (_, value) => { count = value; }};
  const budget = new Budget({storage:{transaction:fn => fn(tx)}});
  let reads = 0;
  const env = {
    BUDGET: { idFromName: x => x, get: () => ({ fetch: url => budget.fetch(new Request(url)) }) },
    FILES: {get:async () => { reads++; return {body:"abc",size:3,httpEtag:'"abc"',range:{offset:0,length:3}}; }},
    LIMIT: {limit:async () => ({success:true})},
  };
  const cache = new Map();
  globalThis.caches = {default:{
    match:async req => cache.get(req.url)?.clone(),
    put:async (url,res) => cache.set(url,res),
  }};
  const request = (path=file) => worker.fetch(new Request(host+path),env,{waitUntil(){}});
  return {request,env,reads:()=>reads};
}

test("monthly limit redirects uncached binaries without reading R2",async()=>{
  const {request,reads} = setup(8000000);
  const r = await request();
  assert.equal(r.status,302);
  assert.equal(r.headers.get("Location"),"https://github.com/Astrimera/Subwake-Windows/releases/download/"+file);
  assert.equal((await request("stable.json")).status,503);
  assert.equal((await request("latest/Subwake-Setup.exe")).status,302);
  assert.equal(reads(),0);
});

test("cache hits survive the cutoff, query strings cannot bypass the cache",async()=>{
  const {request,reads} = setup(7999999);
  const first = await request();
  assert.equal(first.status,200);
  assert.equal(first.headers.get("X-Subwake-Cache"),"MISS");
  assert.equal((await request(file+"?v=2")).headers.get("X-Subwake-Cache"),"HIT");
  assert.equal((await request(file+".sig")).status,302);
  assert.equal(reads(),1);
});

test("rate limit precedes storage and budget errors fall back safely",async()=>{
  const {request,env,reads} = setup();
  env.LIMIT.limit = async () => ({success:false});
  assert.equal((await request()).status,429);
  env.LIMIT.limit = async () => ({success:true});
  env.BUDGET.get = () => {throw Error("offline")};
  assert.equal((await request()).status,302);
  assert.equal((await request("unlisted")).status,404);
  assert.equal(reads(),0);
});
