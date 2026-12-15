import React, { useEffect, useRef, useState } from 'react';
import { Loader2, Upload, X } from 'lucide-react';
import type { Garment } from '../types';
import { getCurrentCustomerIdToken as getSessionToken } from '../services/firebase';
import { resizeImage } from '../services/tryOnService';

async function jpeg(src: string) {
  const img = await resizeImage(src);
  if (!img.startsWith('data:image/jpeg;base64,') || img.length > 1800000) {
    throw new Error('Fotoğraf okunamadı. Daha küçük bir JPEG veya PNG seçin.');
  }
  return img;
}

export default function MerchantPreview({item, onClose}: {item: Garment | null; onClose: () => void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [product, setProduct] = useState(item?.imageUrl || '');
  const [person, setPerson] = useState('');
  const [category, setCategory] = useState('tops');
  const [photoType, setPhotoType] = useState('flat-lay');
  const [consent, setConsent] = useState(false);
  const [result, setResult] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  async function choose(file: File, set: (value:string) => void) {
    setReading(true);
    setError('');
    setConsent(false);
    set('');
    const src = URL.createObjectURL(file);
    try { set(await jpeg(src)); }
    catch { setError('Fotoğraf açılamadı. JPEG veya PNG seçin.'); }
    finally { URL.revokeObjectURL(src); setReading(false); }
  }

  async function submit() {
    if (busy || reading || !consent || !person || !product) return;
    setBusy(true);
    setError('');
    try {
      const merchantToken = await getSessionToken();
      if (!merchantToken) throw Error('Mağaza hesabınıza tekrar giriş yapın.');
      let photo = product;
      if (!product.startsWith('data:')) {
        try {
          const response = await fetch(product, {credentials:'omit'});
          if (!response.ok) throw Error();
          const src = URL.createObjectURL(await response.blob());
          try { photo = await jpeg(src); } finally { URL.revokeObjectURL(src); }
        } catch { throw Error('Kayıtlı görsel açılamadı. Ürün fotoğrafını cihazınızdan seçin.'); }
      } else photo = await jpeg(product);
      const response = await fetch('/api/try-on', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({merchantPreview:true,merchantToken,person,product:photo,category,photoType,fashnConsent:consent}),
        signal:AbortSignal.timeout(140000),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.success || !data.imageUrl?.startsWith('data:image/webp;base64,')) {
        throw Error(data?.message || 'Deneme tamamlanamadı. Lütfen daha sonra tekrar deneyin.');
      }
      setResult(data.imageUrl);
      dialog.current?.scrollTo(0,0);
    } catch (err) {
      setError(err instanceof Error && err.name === 'Error' ? err.message : 'Bağlantı kesildi. Lütfen daha sonra tekrar deneyin.');
    } finally { setBusy(false); }
  }

  function picker(label:string, value:string, set:(v:string)=>void) {
    return <label className="relative cursor-pointer rounded-xl border border-mirrorly-paper p-2 text-center text-xs font-medium focus-within:ring-2 focus-within:ring-boutique-gold">
      <span>{label}</span>
      <input className="absolute inset-0 w-full h-full opacity-0 cursor-pointer" type="file" accept="image/*"
        aria-label={label} onChange={e=>{const file=e.target.files?.[0]; if(file) void choose(file,set); e.target.value='';}} />
      {value ? <img src={value} alt="" className="mt-2 h-32 w-full object-contain rounded-lg" /> :
        <span className="mt-2 flex h-32 items-center justify-center bg-mirrorly-cream rounded-lg"><Upload size={22} /></span>}
      <span className="block pt-2">{value?'Değiştir':'Fotoğraf seç'}</span>
    </label>;
  }

  return <dialog ref={dialog} onCancel={e=>{e.preventDefault();if(!busy)onClose();}}
    aria-label="Görselle dene" className="m-auto max-h-[92dvh] w-[94vw] max-w-md overflow-y-auto rounded-2xl bg-white p-5 text-mirrorly-black shadow-xl backdrop:bg-black/50">
    <div className="flex items-center justify-between gap-2 mb-4">
      <h2 className="font-serif text-2xl truncate">{item?.name || 'Görselle dene'}</h2>
      <button type="button" disabled={busy} aria-label="Kapat" className="p-2 rounded-full bg-mirrorly-cream disabled:opacity-40" onClick={onClose}><X size={18}/></button>
    </div>
    {result ? <>
      <img src={result} className="mx-auto max-h-[60dvh] rounded-xl" alt="Sanal deneme sonucu"/>
      <div className="mt-4 flex items-center justify-around text-sm">
        <button type="button" onClick={()=>{setResult('');setConsent(false);}}>Tekrar dene</button>
        <a download="mirrorly-deneme.webp" href={result} className="rounded-xl bg-mirrorly-black text-white px-5 py-3">Sonucu indir</a>
      </div>
    </> : <fieldset disabled={busy || reading} className="space-y-4 min-w-0">
      <div className="grid grid-cols-2 gap-3">
        {picker('Ürün fotoğrafı',product,setProduct)}
        {picker('Kişi fotoğrafı',person,setPerson)}
      </div>
      <div className="grid grid-cols-2 gap-3 text-xs">
        <label>Ürün türü<select className="block mt-1 w-full p-2 rounded-lg bg-mirrorly-cream" value={category} onChange={e=>setCategory(e.target.value)}>
          <option value="tops">Üst giyim</option><option value="bottoms">Alt giyim</option><option value="one-pieces">Elbise / Tulum</option>
        </select></label>
        <label>Ürün görseli<select className="block mt-1 w-full p-2 rounded-lg bg-mirrorly-cream" value={photoType} onChange={e=>setPhotoType(e.target.value)}>
          <option value="flat-lay">Tek başına</option><option value="model">Manken üzerinde</option>
        </select></label>
      </div>
      <p className="text-xs leading-relaxed">Ücretsiz pilotta tüm mağazalar ve demo için günde toplam 10 deneme var. Mağaza kredisi harcanmaz. Sonuç geçmişe kaydedilmez.</p>
      <label className="flex gap-2 text-xs leading-relaxed">
        <input type="checkbox" className="self-start mt-1" checked={consent} onChange={e=>setConsent(e.target.checked)}/>
        Görselleri paylaşma iznim var. Yalnızca yetişkin fotoğrafı kullanıyorum. İki görselin Hugging Face üzerindeki herkese açık FASHN demosuna gönderilmesini ve geçici bağlantılarla erişilebilir olabileceğini kabul ediyorum.
      </label>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      <button type="button" disabled={!person || !product || !consent || busy || reading} onClick={submit}
        className="flex w-full items-center justify-center gap-2 rounded-xl bg-mirrorly-black py-3 text-white disabled:opacity-50">
        {busy && <Loader2 size={18} className="animate-spin"/>}{busy?'Görsel hazırlanıyor…':reading?'Fotoğraf okunuyor…':'Üzerimde dene'}
      </button>
    </fieldset>}
  </dialog>;
}
