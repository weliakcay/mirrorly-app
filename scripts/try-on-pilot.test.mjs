import {test, mock} from 'node:test';
import assert from 'node:assert/strict';
let count = 0;
const ref = {
  id:'g1', collection:()=>ref, doc:()=>ref,
  get:async()=>({exists:true,id:'g1',data:()=>({merchantUid:'demo-merchant',imageUrl:'data:image/jpeg;base64,/9j/'})}),
  runTransaction:fn=>fn({
    get: async()=>({exists:true,data:()=>({count})}),
    set: (_,row)=>{count=row.count},
  }),
};
mock.module('../server/firebaseAdmin.js',{namedExports:{getAdminDb:()=>ref,getAdminAuth:()=>{}}});
const {handleTryOnRequest} = await import('../server/tryOnService.js');
const payload={merchantUid:'demo-merchant',garmentId:'g1',userPhotoDataUrl:'data:image/jpeg;base64,/9j/'};
test('Consent before upload and daily cap',async t=>{
  const network=t.mock.method(globalThis,'fetch',async()=>{throw Error('Offline')});
  count=0;
  assert.equal((await handleTryOnRequest(payload)).status,400);
  assert.equal(count,0);
  const ok={...payload,fashnConsent:true};
  count=10;
  assert.equal((await handleTryOnRequest(ok)).status,429);
  assert.equal(network.mock.callCount(),0);
  count=9;
  assert.equal((await handleTryOnRequest(ok)).status,503);
  assert.equal(network.mock.callCount(),1);
  assert.equal(count,10);
  assert.match(network.mock.calls[0].arguments[0],/^https:\/\/fashn-ai-fashn-vton-1-5\.hf\.space\//);
});
