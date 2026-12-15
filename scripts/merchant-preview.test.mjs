import {test, mock} from 'node:test';
import assert from 'node:assert/strict';
let count=0, status='active';
const ref={
  collection:()=>ref, doc:()=>ref,
  get:async()=>({exists:!!status, data:()=>({status})}),
  runTransaction:fn=>fn({
    get: async()=>({exists:true,data:()=>({count})}),
    set: (_,row)=>{count=row.count},
  }),
};
mock.module('../server/firebaseAdmin.js',{namedExports:{
  getAdminDb:()=>ref,
  getAdminAuth:()=>({verifyIdToken:async token=>{
    if(token!=='valid')throw Error('invalid');
    return {uid:'store'};
  }}),
}});
const {handleTryOnRequest}=await import('../server/tryOnService.js');
const img='data:image/jpeg;base64,/9j/AA==';
const input={merchantPreview:true,person:img,product:img,category:'tops',photoType:'flat-lay',fashnConsent:true,merchantToken:'valid'};
test('Only an authenticated active store with consent can start a preview',async t=>{
  const net=t.mock.method(globalThis,'fetch',async()=>{throw Error('offline')});
  for(const [profile,changes,code] of [
    ['active',{merchantToken:null},401],
    [null,{},403],['pending',{},403],['active',{fashnConsent:false},400],
    ['active',{category:'unknown'},400],['active',{product:'https://example.invalid/'},400],
  ]){
    status=profile;
    assert.equal((await handleTryOnRequest({...input,...changes})).status,code);
  }
  assert.equal(count,0);
  count=10;
  assert.equal((await handleTryOnRequest(input)).status,429);
  assert.equal(net.mock.callCount(),0);
  count=9;
  assert.equal((await handleTryOnRequest(input)).status,503);
  assert.equal(count,10);
  assert.equal(net.mock.callCount(),1);
  assert.match(net.mock.calls[0].arguments[0],/^https:\/\/fashn-ai-fashn-vton-1-5\.hf\.space\//);
});

test('Merchant uploads use the selected garment settings, no token is passed to FASHN', async t=>{
  status='active';
  count=0;
  const calls=[];
  t.mock.method(globalThis,'fetch',async (url, options)=>{
    calls.push(url);
    assert.ok(!options.headers?.Authorization);
    if(url.endsWith('/upload')) {
      assert.deepEqual([...options.body.keys()],['files','files']);
      return Response.json(['/tmp/gradio/abc/person.jpg','/tmp/gradio/def/garment.jpg']);
    }
    if(url.endsWith('/call/try_on')){
      assert.deepEqual(JSON.parse(options.body).data.slice(2,4),['one-pieces','model']);
      return Response.json({event_id:'a'.repeat(32)});
    }
    if(url.includes('/call/try_on/'))return new Response('event: complete\ndata: [{"path":"/tmp/gradio/abc/image.webp"}]\n\n');
    return new Response(Buffer.from('RIFF0000WEBP'));
  });
  const r=await handleTryOnRequest({...input,category:'one-pieces',photoType:'model'});
  assert.equal(r.status,200);
  assert.equal(r.body.creditCost,0);
  assert.equal(count,1);
  assert.equal(calls.length,4);
  assert.ok(calls.every(url=>url.startsWith('https://fashn-ai-fashn-vton-1-5.hf.space/')));
});
