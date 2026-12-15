import { isPilot, tryFashn, runFashn } from "./fashn.js";
import { getAdminAuth, getAdminDb } from "./firebaseAdmin.js";
import { hasTryOnBalance, generateTryOnWithKie, uploadBase64FileToKie } from "./kie.js";

const COLLECTION_PRIVATE_PROFILE = "merchant_profiles";
const COLLECTION_CUSTOMER_PROFILE = "customer_profiles";
const COLLECTION_GARMENTS = "garments";
const COLLECTION_CUSTOMER_CREDIT_TRANSACTIONS = "credit_transactions";
const DEFAULT_MODEL_PRESET = "balanced";

const sanitizeFilename = (value) =>
  value.replace(/[^a-z0-9]/gi, "_").toLowerCase() || "mirrorly";

const uploadDataUrlToKie = async ({ dataUrl, uploadPath, fileName }) => {
  return uploadBase64FileToKie({
    base64Data: dataUrl,
    uploadPath,
    fileName,
  });
};

const getGarmentById = async (garmentId, merchantUid) => {
  const db = getAdminDb();

  // Hizli yol: merchantUid (client'tan hint) varsa dogrudan doc get — collectionGroup
  // taramasi yok. merchantUid dogrulanmaz; sadece lookup hint'i, kredi hep garment
  // dokumanindaki merchantUid'den dusulur. Yanlis/eksikse asagidaki taramaya duser.
  if (merchantUid) {
    const directSnap = await db
      .collection(COLLECTION_PRIVATE_PROFILE)
      .doc(merchantUid)
      .collection(COLLECTION_GARMENTS)
      .doc(garmentId)
      .get();
    if (directSnap.exists) {
      const garment = directSnap.data();
      return { ...garment, id: directSnap.id, merchantUid: garment.merchantUid || merchantUid };
    }
  }

  const snapshots = await db.collectionGroup(COLLECTION_GARMENTS).get();
  const match = snapshots.docs.find((snapshot) => snapshot.id === garmentId);

  if (!match) return null;

  const garment = match.data();
  return {
    ...garment,
    id: match.id,
    merchantUid: garment.merchantUid || match.ref.parent.parent?.id || "",
  };
};

const getMerchantPrivateProfile = async (merchantUid) => {
  const snapshot = await getAdminDb().collection(COLLECTION_PRIVATE_PROFILE).doc(merchantUid).get();
  if (!snapshot.exists) return null;

  return {
    ...snapshot.data(),
    uid: merchantUid,
    role: "merchant",
  };
};

const getCustomerProfile = async (customerUid) => {
  const snapshot = await getAdminDb().collection(COLLECTION_CUSTOMER_PROFILE).doc(customerUid).get();
  if (!snapshot.exists) return null;

  return {
    ...snapshot.data(),
    uid: customerUid,
    role: "customer",
  };
};

const INSUFFICIENT_CREDIT = "INSUFFICIENT_CREDIT";

// Krediyi Kie cagrisindan ONCE atomik REZERVE et → TOCTOU (kontrol ile dusum arasi
// ~50sn boslukta paralel isteklerin ayni krediyi N kez gecmesi) kapatilir. Yetersizse throw.
const reserveMerchantCreditAtomic = async (merchantUid, creditCost, garmentId) => {
  const db = getAdminDb();
  const ref = db.collection(COLLECTION_PRIVATE_PROFILE).doc(merchantUid);
  const txnRef = ref.collection(COLLECTION_CUSTOMER_CREDIT_TRANSACTIONS).doc();
  return db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    const current = snap.exists && typeof snap.data()?.credits === "number" ? snap.data().credits : 0;
    if (current < creditCost) throw new Error(INSUFFICIENT_CREDIT);
    const newBalance = current - creditCost;
    t.set(ref, { credits: newBalance, updatedAt: Date.now() }, { merge: true });
    t.set(txnRef, {
      id: txnRef.id,
      type: "spend",
      credits: -creditCost,
      label: "Try-on denemesi",
      createdAt: Date.now(),
      balanceAfter: newBalance,
      ...(garmentId ? { garmentId } : {}),
    });
    return newBalance;
  });
};

// Kie basarisiz olursa rezerve edilen krediyi geri yukle (audit log ile).
const refundMerchantCreditAtomic = async (merchantUid, creditCost, garmentId) => {
  const db = getAdminDb();
  const ref = db.collection(COLLECTION_PRIVATE_PROFILE).doc(merchantUid);
  const txnRef = ref.collection(COLLECTION_CUSTOMER_CREDIT_TRANSACTIONS).doc();
  return db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    const current = snap.exists && typeof snap.data()?.credits === "number" ? snap.data().credits : 0;
    const newBalance = current + creditCost;
    t.set(ref, { credits: newBalance, updatedAt: Date.now() }, { merge: true });
    t.set(txnRef, {
      id: txnRef.id,
      type: "refund",
      credits: creditCost,
      label: "Try-on basarisiz — kredi iadesi",
      createdAt: Date.now(),
      balanceAfter: newBalance,
      ...(garmentId ? { garmentId } : {}),
    });
    return newBalance;
  });
};

// Gunluk Kie harcama tavani — maliyet-patlamasi / suistimal devre kesici. Atomik artir;
// tavani asarsa false doner (istek reddedilir, Kie hic cagrilmaz). KIE_DAILY_CAP=0 → kapali.
const KIE_DAILY_CAP = Number(process.env.KIE_DAILY_CAP || 1500);
const checkAndIncrementDailyCap = async (provider, limit) => {
  if (!Number.isFinite(limit) || limit <= 0) return true;
  const db = getAdminDb();
  const dateKey = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
  const ref = db.collection("system_usage").doc(`${provider}_${dateKey}`);
  return db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    const count = snap.exists && typeof snap.data()?.count === "number" ? snap.data().count : 0;
    if (count >= limit) return false;
    t.set(ref, { count: count + 1, date: dateKey, updatedAt: Date.now() }, { merge: true });
    return true;
  });
};

const updateCustomerCredits = async (customerUid, credits) => {
  await getAdminDb()
    .collection(COLLECTION_CUSTOMER_PROFILE)
    .doc(customerUid)
    .set({ credits, updatedAt: Date.now() }, { merge: true });
};

const createCreditTransaction = async ({
  customerUid,
  credits,
  label,
  garmentId,
  balanceAfter,
}) => {
  const transactionRef = getAdminDb()
    .collection(COLLECTION_CUSTOMER_PROFILE)
    .doc(customerUid)
    .collection(COLLECTION_CUSTOMER_CREDIT_TRANSACTIONS)
    .doc();

  await transactionRef.set({
    id: transactionRef.id,
    type: "spend",
    credits: -Math.abs(credits),
    label,
    createdAt: Date.now(),
    balanceAfter,
    garmentId,
  });
};

const normalizeGarmentImage = async (garment) => {
  if (!garment.imageUrl.startsWith("data:")) {
    return { imageUrl: garment.imageUrl, cleanup: async () => {} };
  }

  const imageUrl = await uploadDataUrlToKie({
    dataUrl: garment.imageUrl,
    uploadPath: `mirrorly-temp/garments/${garment.merchantUid}`,
    fileName: `${Date.now()}_${sanitizeFilename(garment.name)}.png`,
  });

  return {
    imageUrl,
    cleanup: async () => {},
  };
};

const providerUnavailable = () => ({
  status: 503,
  body: {
    success: false,
    imageUrl: "",
    code: "TRY_ON_PROVIDER_UNAVAILABLE",
    message: "Sanal deneme hizmeti şu anda kullanılamıyor. Kişisel kredi yüklemenize gerek yok. Lütfen daha sonra tekrar deneyin.",
  },
});

async function merchantPreview(payload) {
  const fail = (status, message) => ({ status, body: { success: false, imageUrl: "", message } });
  let uid;
  try {
    uid = (await getAdminAuth().verifyIdToken(payload.merchantToken)).uid;
  } catch {
    return fail(401, "Lütfen mağaza hesabınıza tekrar giriş yapın.");
  }
  const profile = await getMerchantPrivateProfile(uid);
  if (!profile || (profile.status && profile.status !== "active")) {
    return fail(403, "Bu işlem için aktif mağaza hesabı gerekiyor.");
  }
  const { person, product, category, photoType } = payload;
  if (payload.fashnConsent !== true || !["tops", "bottoms", "one-pieces"].includes(category) ||
      !["model", "flat-lay"].includes(photoType) ||
      ![person, product].every(photo => typeof photo === "string" && photo.length <= 1800000 &&
        /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/.test(photo))) {
    return fail(400, "İki görseli, ürün türünü ve aktarım onayını kontrol edin.");
  }
  if (!(await checkAndIncrementDailyCap("fashn", 10))) {
    return fail(429, "Günlük 10 pilot denemesi kullanıldı. Lütfen yarın tekrar deneyin.");
  }
  try {
    const imageUrl = await runFashn(person, product, category, photoType);
    return { status: 200, body: { success: true, imageUrl, creditCost: 0 } };
  } catch {
    return fail(503, "Ücretsiz sunucu şu an görsel üretemedi. GPU kotası dolmuş olabilir. Mağaza kredisi harcanmadı.");
  }
}

export const handleTryOnRequest = async (payload) => {
  try {
    if (payload?.merchantPreview === true) return await merchantPreview(payload);
    const garmentId = payload?.garmentId?.trim();
    const userPhotoDataUrl = payload?.userPhotoDataUrl?.trim();
    const requestedCustomerUid = payload?.customerUid?.trim();
    const customerAuthToken = payload?.customerAuthToken?.trim();
    const requestedMerchantUid = payload?.merchantUid?.trim();

    if (!garmentId || !userPhotoDataUrl) {
      return {
        status: 400,
        body: {
          success: false,
          imageUrl: "",
          message: "Garment ID ve kullanıcı görseli zorunlu.",
        },
      };
    }

    // Server-authoritative dogrulama: customerUid'e guvenmeden once Firebase
    // ID token'i ile sahibini dogrula. Anonim (guest) try-on'da bu adim atlanir.
    let customerUid;
    if (requestedCustomerUid) {
      if (!customerAuthToken) {
        return {
          status: 401,
          body: {
            success: false,
            imageUrl: "",
            message: "Musteri oturumu dogrulanamadi. Lutfen tekrar giris yapin.",
          },
        };
      }

      try {
        const decodedToken = await getAdminAuth().verifyIdToken(customerAuthToken);
        if (decodedToken.uid !== requestedCustomerUid) {
          return {
            status: 403,
            body: {
              success: false,
              imageUrl: "",
              message: "Musteri oturumu eslesmedi. Lutfen tekrar giris yapin.",
            },
          };
        }

        customerUid = decodedToken.uid;
      } catch (error) {
        console.warn("Customer token verify failed:", error);
        return {
          status: 401,
          body: {
            success: false,
            imageUrl: "",
            message: "Musteri oturumu gecersiz. Lutfen tekrar giris yapin.",
          },
        };
      }
    }

    const garment = await getGarmentById(garmentId, requestedMerchantUid);
    if (!garment) {
      return {
        status: 404,
        body: {
          success: false,
          imageUrl: "",
          message: "İlgili ürün bulunamadı.",
        },
      };
    }

    if (isPilot(garment.merchantUid, garment.id)) {
      const fail = (status, message) => ({ status, body: { success: false, imageUrl: "", message } });
      if (payload.fashnConsent !== true) {
        return fail(400, "Fotoğraf aktarımı için onay gerekiyor. Sayfayı yenileyin.");
      }
      if (!userPhotoDataUrl.startsWith("data:image/jpeg;base64,") || userPhotoDataUrl.length > 2400000) {
        return fail(400, "Fotoğraf okunamadı. Lütfen daha küçük bir JPEG seçin.");
      }
      if (!(await checkAndIncrementDailyCap("fashn", 10))) {
        return fail(429, "Bugünkü 10 demo denemesi kullanıldı. Lütfen yarın tekrar deneyin.");
      }
      try {
        const imageUrl = await tryFashn(userPhotoDataUrl, garment);
        return { status: 200, body: { success: true, imageUrl, creditCost: 0 } };
      } catch {
        return fail(503, "Ücretsiz deneme sunucusu şu anda yanıt veremiyor. Lütfen daha sonra tekrar deneyin.");
      }
    }
    if (payload.fashnConsent) return providerUnavailable();

    const merchant = await getMerchantPrivateProfile(garment.merchantUid);
    if (!merchant) {
      return {
        status: 404,
        body: {
          success: false,
          imageUrl: "",
          message: "Mağaza profili bulunamadı.",
        },
      };
    }

    // QR ile gelen deneme = magaza pazarlama butcesinden dusulur. Customer kredisi
    // su an pasif (ileride self-upload/remix icin). Customer profili sadece
    // identify amaciyla cekilir, krediden dusulmez.
    // Tek model stratejisi: tum preset'ler ayni flux-2 ciktisini uretir, bu yuzden
    // deneme basi sabit 1 kredi (eski 1/2/3 preset ucreti adaletsizdi).
    const creditCost = 1;
    const creditOwner = "merchant";
    let customerProfile = null;

    if (customerUid) {
      customerProfile = await getCustomerProfile(customerUid);
    }

    const insufficientBody = {
      success: false,
      imageUrl: "",
      message: `Bu magazanin yeterli kredisi yok. Magaza yetkilisi krediyi yuklediginde tekrar deneyebilirsin.`,
      creditOwner: "merchant",
      remainingCredits: merchant.credits || 0,
      creditCost,
    };

    // Ucuz on-kontrol (Kie'ye/upload'a gitmeden guzel 402).
    if ((merchant.credits || 0) < creditCost) {
      return { status: 402, body: insufficientBody };
    }

    try {
      if (!(await hasTryOnBalance())) {
        console.warn("Try-on: insufficient provider balance");
        return providerUnavailable();
      }
    } catch {
      console.error("Try-on: provider balance check failed");
      return providerUnavailable();
    }

    // Gunluk Kie harcama tavani — maliyet-patlamasi / suistimal devre kesici.
    const capOk = await checkAndIncrementDailyCap("kie", KIE_DAILY_CAP);
    if (!capOk) {
      return {
        status: 429,
        body: {
          success: false,
          imageUrl: "",
          message: "Sistem su an cok yogun. Lutfen biraz sonra tekrar dene.",
        },
      };
    }

    // TOCTOU kapatma: krediyi Kie cagrisindan ONCE atomik rezerve et.
    let remainingCredits;
    try {
      remainingCredits = await reserveMerchantCreditAtomic(garment.merchantUid, creditCost, garmentId);
    } catch (reserveError) {
      if (String(reserveError?.message) === INSUFFICIENT_CREDIT) {
        return { status: 402, body: insufficientBody };
      }
      throw reserveError;
    }

    let garmentTemp;
    try {
      const userImageUrl = await uploadDataUrlToKie({
        dataUrl: userPhotoDataUrl,
        uploadPath: `mirrorly-temp/try-on/${garment.merchantUid}`,
        fileName: `${Date.now()}_${sanitizeFilename(garmentId)}.png`,
      });
      garmentTemp = await normalizeGarmentImage(garment);

      const resultUrl = await generateTryOnWithKie({
        garmentName: garment.name,
        garmentDescription: garment.description,
        garmentImageUrl: garmentTemp.imageUrl,
        preset: merchant.modelPreset || DEFAULT_MODEL_PRESET,
        userImageUrl,
      });

      return {
        status: 200,
        body: {
          success: true,
          imageUrl: resultUrl,
          remainingCredits,
          creditOwner,
          creditCost,
        },
      };
    } catch (kieError) {
      // Kie basarisiz → rezerve edilen krediyi iade et (suistimal/hata bedava kredi yakmasin).
      await refundMerchantCreditAtomic(garment.merchantUid, creditCost, garmentId).catch(() => {
        console.error("Try-on: merchant credit refund failed");
      });
      if (Number(kieError.code) === 402) return providerUnavailable();
      throw kieError;
    } finally {
      await garmentTemp?.cleanup();
    }
  } catch (error) {
    console.error("Try-on API Error:", error);
    return {
      status: 500,
      body: {
        success: false,
        imageUrl: "",
        message: error?.message || "Try-on işlemi sırasında bir hata oluştu.",
      },
    };
  }
};
