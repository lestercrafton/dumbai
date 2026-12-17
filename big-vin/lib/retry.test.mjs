import test from 'node:test';
import assert from 'node:assert/strict';
import {withRetry,httpError,isTransient} from './retry.mjs';

const quiet={sleep:async()=>{},log:()=>{}};

test('transient Site failures are retried until one succeeds',async()=>{
 let calls=0;const waits=[];
 const value=await withRetry(async()=>{calls++;if(calls===1)throw httpError('Site request failed (503).',503);if(calls===2)throw new TypeError('fetch failed');return 'ok';},{...quiet,baseDelayMs:5000,sleep:async ms=>{waits.push(ms);}});
 assert.equal(value,'ok');assert.equal(calls,3);assert.deepEqual(waits,[5000,20000]);
});

test('a 502 from a source is retried, a 401 or 404 fails at once',async()=>{
 for(const [status,expected] of [[502,4],[504,4],[429,4],[401,1],[404,1],[400,1]]){
  let calls=0;
  await assert.rejects(withRetry(async()=>{calls++;throw httpError('HTTP '+status,status);},quiet),new RegExp('HTTP '+status));
  assert.equal(calls,expected,'status '+status);
 }
});

test('timeouts and dropped connections are transient, programming errors are not',()=>{
 assert.equal(isTransient(Object.assign(new Error('The operation was aborted due to timeout'),{name:'TimeoutError'})),true);
 assert.equal(isTransient(Object.assign(new TypeError('fetch failed'),{cause:{code:'ECONNRESET'}})),true);
 assert.equal(isTransient(new SyntaxError('Unexpected token < in JSON')),false);
 assert.equal(isTransient(new TypeError('x is not a function')),false);
});

test('an aborted run stops retrying',async()=>{
 const controller=new AbortController();let calls=0;
 await assert.rejects(withRetry(async()=>{calls++;controller.abort();throw httpError('HTTP 503',503);},{...quiet,signal:controller.signal}),/503/);
 assert.equal(calls,1);
});
