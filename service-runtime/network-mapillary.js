import { createCollectionNetwork } from "./network-proxy.js";

const GRAPH_URL = "https://graph.mapillary.com/images";

function invalid(message) { return Object.assign(new Error(message), { status: 400 }); }

/** Fixed upstream and bounded batches: the local MCP never needs a proxy client. */
export async function fetchMapillaryMetadataViaNetwork(body, { signal, networkFactory = createCollectionNetwork } = {}) {
  if (!Array.isArray(body?.panoids) || body.panoids.length === 0 || body.panoids.length > 10_000) throw invalid("Mapillary 元信息需要 1 至 10000 个影像 ID。");
  const ids = [...new Set(body.panoids.map(value => {
    if (typeof value !== "string" || !/^\d{1,64}$/.test(value)) throw invalid("Mapillary 影像 ID 必须为数字字符串。");
    return value;
  }))];
  const token = body.accessToken;
  if (typeof token !== "string" || !token.trim() || token.length > 8192 || /[\r\n\0]/.test(token)) throw invalid("需要有效的 Mapillary access token。");
  const network = networkFactory(Object.hasOwn(body, "proxyUrl") ? body.proxyUrl : undefined, { ...(Object.hasOwn(body, "noProxy") ? { noProxy: body.noProxy } : {}) });
  const found = new Map();
  let next = 0;
  const timeout = AbortSignal.timeout(90_000);
  const cancel = new AbortController();
  const combined = AbortSignal.any([cancel.signal, timeout, ...(signal ? [signal] : [])]);
  try {
    const workers = Array.from({ length: Math.min(4, Math.ceil(ids.length / 50)) }, async () => {
      while (next < ids.length) {
        const batch = ids.slice(next, next + 50);
        next += 50;
        const url = new URL(GRAPH_URL);
        url.searchParams.set("image_ids", batch.join(","));
        url.searchParams.set("fields", "id,geometry,computed_geometry,captured_at,compass_angle,computed_compass_angle,is_pano,camera_type,width,height,sequence,creator,thumb_256_url,thumb_1024_url,thumb_2048_url,thumb_original_url");
        const response = await network.fetch(url.href, { headers: { authorization: `OAuth ${token}` }, redirect: "error", signal: combined });
        if (!response.ok) {
          await response.body?.cancel();
          throw Object.assign(new Error(`Mapillary Graph 请求失败（HTTP ${response.status}）。`), { status: response.status === 429 ? 429 : 502, safeMapillaryError: true });
        }
        const payload = await response.json();
        if (!Array.isArray(payload?.data)) throw Object.assign(new Error("Mapillary Graph 返回的元信息格式无效。"), { status: 502, safeMapillaryError: true });
        const wanted = new Set(batch);
        for (const record of payload.data) if (record && wanted.has(String(record.id))) found.set(String(record.id), record);
      }
    });
    await Promise.all(workers);
    return ids.map(id => found.get(id)).filter(Boolean);
  } catch (error) {
    const wasAborted = combined.aborted;
    cancel.abort();
    // Never echo upstream bodies, proxy credentials or access tokens.
    if (error.safeMapillaryError) throw error;
    throw Object.assign(new Error(wasAborted ? "Mapillary 元信息请求已取消或超时。" : "Mapillary 元信息请求失败，请使用 panoon_network_status 检查出站代理。"), { status: wasAborted ? 504 : 502 });
  } finally {
    await network.close();
  }
}
