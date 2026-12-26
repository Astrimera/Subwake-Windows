const repo = "Astrimera/Subwake-Windows";
const gh = "https://github.com/" + repo + "/releases";
const exe = "Subwake-Setup.exe";
const version = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const binary = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const key = "MCowBQYDK2VwAyEARxBZ+AvVI+GcW0m9GlYqMgA3n+/JumGAr/f7gfjZJdM=";

// Reserve before accessing R2. The same object accounts for every edge location.
// A storage/limit failure must send traffic to GitHub, never to an unmetered read.
export class Budget {
  constructor(ctx) { this.store = ctx.storage; }
  async fetch(req) {
    const period = new Date().toISOString().slice(0,7);
    const write = new URL(req.url).pathname === "/sync";
    const allowed = await this.store.transaction(async tx => {
      const key = period + (write ? "-sync" : "-reads");
      const count = (await tx.get(key)) || 0;
      if (count >= (write ? 4000 : 8000000)) return false;
      await tx.put(key, count + 1);
      return true;
    });
    return new Response(null, {status:allowed ? 204 : 429});
  }
}

async function reserve(env, kind) {
  const stub = env.BUDGET.get(env.BUDGET.idFromName("subwake-v1"));
  return (await stub.fetch("https://budget/" + kind)).ok;
}

const retry = () => new Response("Use GitHub Releases", {status:503, headers:{"Cache-Control":"no-store"}});
const redirect = url => new Response(null,{status:302, headers:{Location:url,"Cache-Control":"no-store"}});
const fallback = path => path.endsWith(".json") ? retry() :
  redirect(gh + (path.startsWith("latest/") ? "/latest/download/" + exe : "/download/" + path));

async function serve(req, env, ctx) {
  const url = new URL(req.url);
  const path = url.pathname.slice(1);
  const latest = path === "latest/" + exe;
  const feed = path === "stable.json" || path === "beta.json";
  if (!["GET","HEAD"].includes(req.method)) return new Response(null,{status:405});
  if (!latest && !feed && !/^v\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[\w.-]{1,64})?\/Subwake-Setup\.exe(?:\.sig)?$/.test(path))
    return new Response(null,{status:404});
  try {
    const ip = req.headers.get("CF-Connecting-IP") || "anonymous";
    if (!(await env.LIMIT.limit({key:ip})).success)
      return new Response("Too many requests",{status:429,headers:{"Retry-After":"60","Cache-Control":"no-store"}});
    const object = latest ? "stable.json" : path;
    const canonical = url.origin + "/" + object;
    const range = !latest && !feed && req.method === "GET" && req.headers.get("Range");
    if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) return new Response(null,{status:416});
    const cache = caches.default;
    let res = await cache.match(new Request(canonical,range ? {headers:{Range:range}} : {}));
    if (!res) {
      if (!await reserve(env,"read")) return fallback(path);
      const head = req.method === "HEAD" && !latest;
      const item = head ? await env.FILES.head(object) :
        await env.FILES.get(object,range ? {range:req.headers} : {});
      if (!item) return object === "beta.json" ? new Response(null,{status:404}) : fallback(path);
      const h = new Headers({
        "Content-Type":object.endsWith(".json") ? "application/json" : "application/octet-stream",
        "Content-Length":String(item.size), "ETag":item.httpEtag, "Accept-Ranges":"bytes",
        "Cache-Control":feed || latest ? "public, max-age=60" : "public, max-age=86400, immutable",
        "X-Content-Type-Options":"nosniff"
      });
      if (object.endsWith(".exe")) h.set("Content-Disposition",'attachment; filename="Subwake-Setup.exe"');
      if (range && item.range) {
        const {offset,length}=item.range;
        h.set("Content-Range","bytes "+offset+"-"+(offset+length-1)+"/"+item.size);
        h.set("Content-Length",String(length));
      }
      res = new Response(item.body || null,{headers:h,status:range && item.range ? 206 : 200});
      if (!range && !head) ctx.waitUntil(cache.put(canonical,res.clone()).catch(()=>{}));
      res.headers.set("X-Subwake-Cache","MISS");
    } else {
      res = new Response(res.body,res);
      res.headers.set("X-Subwake-Cache","HIT");
    }
    if (feed) res.headers.set("Cache-Control","no-store");
    if (latest) {
      const m=await res.json();
      return version.test(m.version) ? redirect(url.origin+"/v"+m.version+"/"+exe) : fallback(path);
    }
    return req.method === "HEAD" ? new Response(null,res) : res;
  } catch { return fallback(path); }
}

const headers = {"User-Agent":"Subwake-Release-Mirror","Accept-Encoding":"identity"};
async function get(url, method = "GET") {
  const res = await fetch(url,{headers,method});
  if (!res.ok) {
    await res.body?.cancel();
    throw Error(new URL(url).pathname.split("/").pop()+" returned HTTP "+res.status);
  }
  return res;
}

// GitHub's anonymous API quota is shared across a Cloudflare egress IP.
// The public release page provides candidates only. Never follow a URL from HTML.
async function latestRelease() {
  try {
    const release = await (await get("https://api.github.com/repos/"+repo+"/releases/latest")).json();
    if (release.draft || release.prerelease) return null;
    return {tag:release.tag_name, asset:release.assets?.find(a=>a.name===exe && a.state==="uploaded")};
  } catch (error) {
    console.warn("Release API unavailable, trying GitHub web", error.message);
    // Both redirects identify the latest stable tag. Do not trust their hosts or paths.
    for (const [route,prefix,suffix] of [
      ["/latest/download/"+exe+".sig", gh+"/download/", "/"+exe+".sig"],
      ["/latest", gh+"/tag/", ""],
    ]) {
      const res = await fetch(gh+route,{headers,redirect:"manual"});
      await res.body?.cancel();
      const location = res.headers.get("Location") || "";
      if ([301,302,303,307,308].includes(res.status) &&
          location.startsWith(prefix) && location.endsWith(suffix)) {
        return {tag:location.slice(prefix.length,location.length-suffix.length)};
      }
      if (res.headers.has("Retry-After")) break;
    }
    throw Error("No valid GitHub stable release redirect");
  }
}

async function webAsset(tag, url) {
  const html = await (await get(gh+"/expanded_assets/"+tag)).text();
  const row = html.split("</li>").find(item=>item.includes('href="'+new URL(url).pathname+'"'));
  const digest = row?.match(/\bsha256:[0-9a-f]{64}\b/i)?.[0].toLowerCase();
  if (!digest) throw Error("Missing GitHub installer digest");
  const info = await get(url,"HEAD");
  return {digest, size:Number(info.headers.get("Content-Length"))};
}

async function sync(env) {
  if (!await reserve(env,"sync")) return;
  const release = await latestRelease();
  if (!release) return;
  const tag = release.tag;
  if (typeof tag !== "string" || !tag.startsWith("v") || !version.test(tag.slice(1)))
    throw Error("Invalid stable release tag");
  console.log("Stable release",tag,release.asset ? "API" : "web");
  const old = await env.FILES.get("stable.json");
  if (old) {
    const current = (await old.json()).version;
    if (version.test(current) && current.localeCompare(tag.slice(1),"en",{numeric:true}) >= 0) return;
  }
  const path = tag + "/" + exe;
  const url = gh + "/download/" + path;
  const asset = release.asset ?? await webAsset(tag,url);
  if (!/^sha256:[a-f0-9]{64}$/.test(asset.digest) || !Number.isSafeInteger(asset.size) ||
      asset.size <= 16 || asset.size > 1073741824) throw Error("Invalid GitHub metadata");
  const sig = (await (await get(url+".sig")).text()).trim();
  const digest = asset.digest.slice(7);
  const payload = JSON.stringify(["Subwake Windows x64 installer signature v1",repo.toLowerCase(),
    tag.slice(1),false,asset.size,digest]);
  const publicKey = await crypto.subtle.importKey("spki",binary(key),"Ed25519",false,["verify"]);
  if (!await crypto.subtle.verify("Ed25519",publicKey,binary(sig),new TextEncoder().encode(payload)))
    throw Error("Invalid publisher signature");
  const list = await env.FILES.list({limit:1000});
  // At the storage cutoff only publish verified metadata; downloads fall back to GitHub.
  if (!list.truncated && list.objects.reduce((sum,i)=>sum+i.size,0)+asset.size+1024 <= 8000000000) {
    const file = await get(url);
    if (Number(file.headers.get("Content-Length"))!==asset.size) throw Error("Length mismatch");
    await env.FILES.put(path,file.body,{sha256:digest,httpMetadata:{contentType:"application/octet-stream"}});
    await env.FILES.put(path+".sig",sig+"\n");
  }
  const manifest = {version:tag.slice(1),prerelease:false,bytes:asset.size,digest,signature:sig};
  const result = await env.FILES.put("stable.json",JSON.stringify(manifest)+"\n",{
    onlyIf:old ? {etagMatches:old.etag} : {etagDoesNotMatch:"*"},httpMetadata:{contentType:"application/json"}});
  if (!result) throw Error("Manifest changed concurrently");
}
export default {fetch:serve,scheduled:(_event,env,ctx)=>ctx.waitUntil(sync(env))};
