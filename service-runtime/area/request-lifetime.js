export const AREA_REQUEST_VALIDITY_MILLIS = 24 * 60 * 60 * 1000;
export const AREA_REQUEST_CLOCK_TOLERANCE_MILLIS = 5 * 60 * 1000;

export function validateCollectionRequest(body, timestamp) {
  if (!body.collectionRequestId) return;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.collectionRequestId)) {
    throw Object.assign(new Error("collectionRequestId 必须使用 UUID 格式。"), { status: 400 });
  }
  const created = body.collectionRequestCreatedAtMillis;
  if (!Number.isSafeInteger(created) || created > timestamp + AREA_REQUEST_CLOCK_TOLERANCE_MILLIS) {
    throw Object.assign(new Error("请提供有效的 collectionRequestCreatedAtMillis。"), { status: 400 });
  }
  if (created <= timestamp - AREA_REQUEST_VALIDITY_MILLIS) {
    throw Object.assign(new Error("采集请求已超过二十四小时有效期，请重新创建采集请求。"), { status: 410 });
  }
}

export function pruneAreaCancellationRequests(requests, timestamp) {
  const cutoff = timestamp - AREA_REQUEST_VALIDITY_MILLIS - AREA_REQUEST_CLOCK_TOLERANCE_MILLIS;
  for (const [id, entry] of requests) if (entry.cancelRequestedAtMillis <= cutoff) requests.delete(id);
}
