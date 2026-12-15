// node --experimental-test-module-mocks --test scripts/try-on-credit.test.mjs
import { test, mock } from "node:test";
import assert from "node:assert/strict";

process.env.KIE_API_KEY = "test";
process.env.KIE_MODEL_PRIMARY = "flux-2/pro-image-to-image";
process.env.KIE_MODEL_PRIMARY_RESOLUTION = "1K";
process.env.KIE_DAILY_CAP = "0";
let events;
const ref = {
  id: "demo", collection: () => ref, doc: () => ref,
  get: async () => ({ exists: true, data: () => ({
    credits: 3, merchantUid: "store", name: "shirt", imageUrl: "data:image/png;base64,AA==",
  }) }),
  runTransaction: fn => fn({
    get: ref.get,
    set: (_, data) => { if (data.type) events.push(data.type); },
  }),
};
mock.module("../server/firebaseAdmin.js", {
  namedExports: { getAdminAuth: () => {}, getAdminDb: () => ref },
});
const { handleTryOnRequest } = await import("../server/tryOnService.js");

for (const [scenario, status, expected] of [
  ["low", 503, []],
  ["unknown", 503, []],
  ["user", 500, ["spend", "refund"]],
  ["garment", 500, ["spend", "refund"]],
  ["race", 503, ["spend", "refund"]],
  ["success", 200, ["spend"]],
]) {
  test(scenario, async t => {
    events = [];
    let uploads = 0;
    t.mock.method(globalThis, "fetch", async url => {
      if (url.endsWith("/credit")) return Response.json({ code: 200, data: scenario === "low" ? 2.84 : scenario === "unknown" ? null : 5 });
      if (url.endsWith("/file-base64-upload")) {
        uploads++;
        const fail = scenario === (uploads === 1 ? "user" : "garment");
        return Response.json({ success: !fail, data: { downloadUrl: "https://example.invalid/input" } });
      }
      if (url.endsWith("/createTask")) return Response.json({ code: scenario === "race" ? 402 : 200, data: { taskId: "t" } });
      if (url.endsWith("/recordInfo?taskId=t")) return Response.json({ code: 200, data: {
        state: "success", resultJson: JSON.stringify({ resultUrls: ["https://example.invalid/result"] }),
      } });
      throw Error("unexpected request");
    });
    const result = await handleTryOnRequest({ garmentId: "shirt", merchantUid: "store", userPhotoDataUrl: "data:image/png;base64,AA==" });
    assert.equal(result.status, status);
    assert.deepEqual(events, expected);
    if (!expected.length) assert.equal(uploads, 0);
    if (status === 200) assert.equal(result.body.imageUrl, "https://example.invalid/result");
  });
}
