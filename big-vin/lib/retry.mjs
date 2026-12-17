// Bounded retries for the Site and other HTTP sources. Only transient failures
// (rate limits, 5xx, dropped connections, timeouts) are retried, with growing
// waits; anything else, including 4xx, fails at once as before.
export const TRANSIENT_STATUSES=new Set([408,429,500,502,503,504,520,521,522,523,524]);
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

/** An HTTP failure that carries its status, marked transient when a retry may help. */
export function httpError(message,status){return Object.assign(new Error(message),{status,transient:TRANSIENT_STATUSES.has(status)});}

export function isTransient(error){
 if(typeof error?.transient==='boolean')return error.transient;
 if(error?.name==='TimeoutError')return true;
 const text=String(error?.message||'')+' '+String(error?.cause?.code||error?.code||'');
 return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE|socket hang up|other side closed|UND_ERR/i.test(text);
}

/** Run task until it succeeds, it fails for a non-transient reason, or attempts run out.
 * Waits are baseDelayMs × attempt² (5 s, 20 s, 45 s by default). */
export async function withRetry(task,{attempts=4,baseDelayMs=Number(process.env.BIG_VIN_RETRY_BASE_MS??5000),signal,sleep=delay,label='Request',log=console.error}={}){
 for(let attempt=1;;attempt++){
  try{return await task(attempt);}
  catch(error){
   if(signal?.aborted||attempt>=attempts||!isTransient(error))throw error;
   const wait=baseDelayMs*attempt*attempt;
   log(`${label} failed (${error.status||error.name||'error'}: ${String(error.message).slice(0,200)}); retry ${attempt}/${attempts-1} in ${Math.round(wait/1000)} s`);
   await sleep(wait);
  }
 }
}
