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

// Public signed metadata for the 0.4.6 release. The installer itself is never fetched in tests.
const tag = "v0.4.6";
const name = "Subwake-Setup.exe";
const gh = "https://github.com/Astrimera/Subwake-Windows/releases";
const digest = "d3b1407d8094409bc2c6db69b5301163cd34eeccf571cc7a8acd56098dc2877e";
const signature = "7+t1WPPC+TmNs0zVMpgyDCgfbeUKpudsvatB9ob4EwqgNVdfyv0cXRZAUmkJL91VaNTbA96Yh8mNrTugl5g+DQ==";
const size = 184540672;

function scheduled(t, {api=403, redirect, current="0.4.5", sig=signature, corrupt=false}={}) {
  const {env}=setup();
  const writes=[];
  const requests=[];
  const download=gh+"/download/"+tag+"/"+name;
  env.FILES={
    get:async()=>({etag:"old", json:async()=>({version:current})}),
    list:async()=>({objects:[],truncated:false}),
    put:async(key,body,opts)=>{
      writes.push(key);
      if(key===tag+"/"+name) {
        assert.equal(opts.sha256,digest);
        if(corrupt)throw Error("checksum rejected");
      }
      if(key==="stable.json") {
        assert.equal(opts.onlyIf.etagMatches,"old");
        assert.deepEqual(JSON.parse(body),{version:"0.4.6",prerelease:false,digest,signature,bytes:size});
      }
      return {};
    },
  };
  t.mock.method(globalThis,"fetch",async(url,opts)=>{
    requests.push(url);
    if(url==="https://api.github.com/repos/Astrimera/Subwake-Windows/releases/latest") {
      return api===200 ? Response.json({tag_name:tag,assets:[{name,state:"uploaded",size,digest:"sha256:"+digest}]})
        : new Response(null,{status:api});
    }
    if(url===gh+"/latest/download/"+name+".sig") {
      assert.equal(opts.redirect,"manual");
      return redirect===429 ? new Response(null,{status:429}) : Response.redirect(redirect??download+".sig");
    }
    if(url===gh+"/latest") return Response.redirect(redirect===429 ? gh+"/tag/"+tag : redirect);
    if(url===gh+"/expanded_assets/"+tag)
      return new Response('<li><a href="'+new URL(download).pathname+'"></a>sha256:'+digest+'</li>');
    if(url===download+".sig")return new Response(sig);
    if(url===download)return new Response(null,{headers:{"Content-Length":String(size)}});
    throw Error("Unexpected fetch: "+url);
  });
  let done;
  worker.scheduled({},env,{waitUntil:promise=>{done=promise}});
  return {done,writes,requests};
}

for (const opts of [{api:200},{api:403},{api:429,redirect:429}]) {
  test("publishes signed metadata last "+JSON.stringify(opts),async t=>{
    const {done,writes,requests}=scheduled(t,opts);
    await done;
    assert.deepEqual(writes,[tag+"/"+name,tag+"/"+name+".sig","stable.json"]);
    assert.equal(requests.includes(gh+"/expanded_assets/"+tag),opts.api!==200);
  });
}

test("quota fallback cannot fetch an off-site release", async t=>{
  const {done,writes,requests}=scheduled(t,{redirect:"https://example.invalid/v0.4.6/"+name+".sig"});
  await assert.rejects(done,/No valid GitHub/);
  assert.equal(requests.some(url=>url.includes("example.invalid")),false);
  assert.deepEqual(writes,[]);
});
test("a bad publisher signature never reaches R2", async t=>{
  const {done,writes}=scheduled(t,{sig:"A"+signature.slice(1)});
  await assert.rejects(done,/Invalid publisher signature/);
  assert.deepEqual(writes,[]);
});
test("a failed R2 checksum never advances stable.json", async t=>{
  const {done,writes}=scheduled(t,{corrupt:true});
  await assert.rejects(done,/checksum rejected/);
  assert.deepEqual(writes,[tag+"/"+name]);
});
test("no downgrade or asset reads on an older GitHub response", async t=>{
  const {done,writes,requests}=scheduled(t,{current:"0.4.10"});
  await done;
  assert.equal(requests.length,2);
  assert.deepEqual(writes,[]);
});

test("latest uses the signed feed's edge cache without pinning a client to an old manifest",async()=>{
  const {request,env}=setup();
  const body=JSON.stringify({version:"0.4.6"});
  let reads=0;
  env.FILES.get=async()=>{reads++;return {body,size:body.length,httpEtag:'"old"'}};
  const feed=await request("stable.json");
  assert.equal(feed.headers.get("Cache-Control"),"no-store");
  assert.equal((await request("latest/"+name)).headers.get("Location"),host+tag+"/"+name);
  assert.equal(reads,1);
});
