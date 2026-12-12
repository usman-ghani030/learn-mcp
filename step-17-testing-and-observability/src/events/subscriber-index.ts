const SUBSCRIBER_INDEX_PREFIX = "events:subscribers:";

interface SubscriberIndexDoc {
  orgId: string;
  userIds: string[];
  updatedAt: string;
}

function indexKey(orgId: string): string {
  return `${SUBSCRIBER_INDEX_PREFIX}${orgId}`;
}

export async function addCompanySubscriber(
  kv: KVNamespace | undefined,
  orgId: string,
  userId: string,
): Promise<void> {
  if (!kv) return;
  const raw = await kv.get(indexKey(orgId));
  const parsed: SubscriberIndexDoc = raw
    ? (JSON.parse(raw) as SubscriberIndexDoc)
    : { orgId, userIds: [], updatedAt: new Date().toISOString() };
  if (!parsed.userIds.includes(userId)) {
    parsed.userIds.push(userId);
    parsed.updatedAt = new Date().toISOString();
    await kv.put(indexKey(orgId), JSON.stringify(parsed));
  }
}

export async function listCompanySubscribers(
  kv: KVNamespace | undefined,
  orgId: string,
): Promise<string[]> {
  if (!kv) return [];
  const raw = await kv.get(indexKey(orgId));
  if (!raw) return [];
  const parsed = JSON.parse(raw) as SubscriberIndexDoc;
  return Array.isArray(parsed.userIds) ? parsed.userIds : [];
}
