const base = 'https://fashn-ai-fashn-vton-1-5.hf.space/gradio_api';
const categories = new Map([['g1', 'one-pieces'], ['g3', 'tops']]);
export const isPilot = (merchant, id) => merchant === 'demo-merchant' && categories.has(id);

function imageBlob(data) {
  const match = /^data:image\/jpeg;base64,([a-zA-Z0-9+/]+=*)$/.exec(data);
  if (!match || data.length > 2400000) throw Error('Invalid JPEG');
  const bytes = Buffer.from(match[1], 'base64');
  if (bytes.readUInt16BE(0) !== 0xffd8) throw Error('Invalid JPEG');
  return new Blob([bytes], {type:'image/jpeg'});
}

export async function tryFashn(person, garment) {
  if (!isPilot(garment.merchantUid, garment.id)) throw Error('Unsupported demo');
  return runFashn(person, garment.imageUrl, categories.get(garment.id), 'flat-lay');
}

export async function runFashn(person, product, category, photoType) {
  if (!['tops', 'bottoms', 'one-pieces'].includes(category) ||
      !['model', 'flat-lay'].includes(photoType)) throw Error('Invalid options');
  const signal = AbortSignal.timeout(110000);
  async function request(path, options = {}) {
    const response = await fetch(base + path, { ...options, signal, redirect: 'error', cache: 'no-store' });
    if (!response.ok) throw Error('FASHN unavailable');
    return response;
  }
  const form = new FormData();
  form.append('files', imageBlob(person), 'person.jpg');
  form.append('files', imageBlob(product), 'garment.jpg');
  const paths = await (await request('/upload', {method:'POST',body:form})).json();
  if (paths.length !== 2 || !paths.every(p => /^\/tmp\/gradio\/[a-f0-9]+\/[a-z]+\.jpg$/.test(p))) throw Error('Upload failed');
  const files = paths.map(path => ({path, meta:{_type:'gradio.FileData'}}));
  const {event_id} = await (await request('/call/try_on', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({data:[...files,category,photoType,30,1.5,42,true]}),
  })).json();
  if (!/^[a-f0-9]{32}$/.test(event_id)) throw Error('Invalid task');
  const stream = await (await request('/call/try_on/' + event_id)).text();
  const match = /event: complete\r?\ndata: ([^\r\n]+)/.exec(stream);
  const path = match && JSON.parse(match[1])?.[0]?.path;
  if (!/^\/tmp\/gradio\/[a-f0-9]+\/image\.webp$/.test(path)) throw Error('No result');
  const bytes = Buffer.from(await (await request('/file=' + path)).arrayBuffer());
  if (bytes.length > 2500000 || bytes.toString('ascii', 0, 4) !== 'RIFF' ||
      bytes.toString('ascii', 8, 12) !== 'WEBP') throw Error('Invalid result');
  return 'data:image/webp;base64,' + bytes.toString('base64');
}
