// Cloudflare Worker entry. Serves precomputed public reads from the D1 read
// cache and hands everything else to the vinext app unchanged. Copied next to
// the built app (dist/server) by scripts/cloudflare-build.mjs.
import {Buffer} from 'node:buffer';
import app from './index.js';
import {apiCacheKey,pageCacheKey,rscCacheKey,routerRequest,readCached,storeStatements,storableHeaders,cachedResponse,fresh,MAX_BODY_CHARS,edgeDirective,withEdge,EDGE_NO_STORE,EDGE_NOT_FOUND,sameBuild,BUILD_HEADER} from './read-cache.mjs';
import {BUILD_ID} from './build-stamp.mjs';

async function fill(env,key,response,source){
 try{
  const body=await response.text();
  if(body.length>MAX_BODY_CHARS)return;
  await env.DB.batch(storeStatements(env.DB,{key,status:response.status,headers:source==='miss'?[...storableHeaders(response.headers),[BUILD_HEADER,BUILD_ID]].sort((a,b)=>a[0]<b[0]?-1:1):storableHeaders(response.headers),renderedAt:new Date().toISOString(),source,body}));
 }catch(error){console.error('Read cache fill failed',key,error);}
}
const decodeBase64=text=>{const b=Buffer.from(text,'base64');return new Uint8Array(b.buffer,b.byteOffset,b.length);};
async function register(env,key){
 try{await env.DB.prepare("INSERT INTO read_cache (key,status,headers,rendered_at,source,parts,body,registered_at) VALUES (?,0,'[]','1970-01-01T00:00:00.000Z','miss',1,'',?) ON CONFLICT(key) DO NOTHING").bind(key,new Date().toISOString()).run();}
 catch(error){console.error('Read cache registration failed',key,error);}
}
function storableLive(response){
 const type=response.headers.get('content-type')||'';
 return response.status===200&&(type.startsWith('application/json')||type.startsWith('text/html')||type.startsWith('text/x-component'))&&!response.headers.has('set-cookie');
}
function cacheOptions(request){
 return {acceptsGzip:/\bgzip\b/i.test(request.headers.get('accept-encoding')||''),decodeBase64};
}
async function cachedOrLive(request,env,ctx,key,{maxAge,source}){
 let hit=null;
 const meter=env.BV_D1_METER?meta=>console.log(JSON.stringify({d1read:meta?.rows_read??0,d1write:meta?.rows_written??0})):undefined;
 try{hit=await readCached(env.DB,key,meter);}catch(error){console.error('Read cache lookup failed',key,error);}
 const kind=source==='miss'?'api':'page';
 // A body from older code is treated as absent: no hit, no stale fallback.
 if(hit&&kind==='api'&&!sameBuild(hit,BUILD_ID))hit=null;
 if(hit&&(maxAge===null||fresh({rendered_at:hit.renderedAt},Date.now(),maxAge)))return withEdge(cachedResponse(hit,'hit',cacheOptions(request)),hit.status===200?edgeDirective(kind):EDGE_NO_STORE);
 // Register the key first, so the renderer picks it up even if this request fails.
 if(!hit&&source==='miss')ctx.waitUntil(register(env,key));
 const stale=hit&&hit.status===200?hit:null;
 // A saved copy must win immediately. Waiting on a live recompute (a CBB
 // card can take longer than the browser's 12s timeout) left every sport tab
 // on "Checking…" when the 45-minute cache had expired and the renderer had
 // not run. Refresh the snapshot in the background so the next visit is fresh.
 if(stale){
  ctx.waitUntil(app.fetch(request,env,ctx).then(r=>storableLive(r)?fill(env,key,r,source):null).catch(error=>console.error('Background refresh failed',key,error)));
  return withEdge(cachedResponse(stale,'stale',cacheOptions(request)),EDGE_NO_STORE);
 }
 const response=await app.fetch(request,env,ctx);
 const storable=storableLive(response);
 if(storable)ctx.waitUntil(fill(env,key,response.clone(),source));
 return withEdge(response,storable?edgeDirective(kind):EDGE_NO_STORE);
}
// Everything outside the read cache keeps running on every request.
async function route(request,env,ctx){
  if(request.method==='GET'&&env.DB&&routerRequest(request)){
   const rscKey=rscCacheKey(request,env.CF_VERSION?.id);
   if(rscKey)return cachedOrLive(request,env,ctx,rscKey,{maxAge:null,source:'page'});
  }
  if(request.method==='GET'&&env.DB&&!routerRequest(request)){
   const url=new URL(request.url);
   const apiKey=apiCacheKey(url);
   if(apiKey)return cachedOrLive(request,env,ctx,apiKey,{maxAge:undefined,source:'miss'});
   const pageKey=pageCacheKey(url,env.CF_VERSION?.id);
   if(pageKey)return cachedOrLive(request,env,ctx,pageKey,{maxAge:null,source:'page'});
  }
  const response=await app.fetch(request,env,ctx);
  // The not-found page (browsers ask for /favicon.ico on every visit) is the same for every
  // path in a deployment, and the edge cache is per deployment, so it is kept briefly.
  const notFoundPage=request.method==='GET'&&response.status===404&&!routerRequest(request)&&!new URL(request.url).pathname.startsWith('/api/')&&(response.headers.get('content-type')||'').startsWith('text/html')&&!response.headers.has('set-cookie');
  return withEdge(response,notFoundPage?EDGE_NOT_FOUND:EDGE_NO_STORE);
}
// Browsers must revalidate HTML every visit so a deploy is picked up on the next load.
async function fetchWithBrowserPolicy(request,env,ctx){
 const response=await route(request,env,ctx);
 const type=response.headers.get('content-type')||'';
 if(!type.startsWith('text/html')||response.headers.has('cache-control'))return response;
 try{response.headers.set('cache-control','no-cache');return response;}
 catch{const copy=new Response(response.body,response);copy.headers.set('cache-control','no-cache');return copy;}
}
export default {fetch:fetchWithBrowserPolicy};
