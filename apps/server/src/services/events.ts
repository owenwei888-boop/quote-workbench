import type { AppDb } from '../db/index.js';
import { conversations, users } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { hasPermission } from '../lib/http.js';
import { canAccessOwner, loadAuthUser } from './rbac.js';

interface Client { id: number; send: (chunk: string) => void; close: () => void; }
const clients = new Map<number, Set<Client>>();
let nextClientId = 1;

export function registerEventClient(userId: number, send: (chunk: string) => void, close: () => void): () => void {
  const client: Client = { id: nextClientId++, send, close };
  const set = clients.get(userId) ?? new Set<Client>();
  set.add(client);
  clients.set(userId, set);
  return () => {
    const current = clients.get(userId);
    current?.delete(client);
    if (current && current.size === 0) clients.delete(userId);
  };
}

export function resetEventClients(): void {
  for (const set of clients.values()) for (const client of set) { try { client.close(); } catch { /* ignore */ } }
  clients.clear();
}

export function publishToUser(userId: number, event: string, payload: Record<string, unknown>): void {
  const set = clients.get(userId);
  if (!set) return;
  const frame = 'event: ' + event + '\ndata: ' + JSON.stringify(payload) + '\n\n';
  for (const client of [...set]) {
    try { client.send(frame); }
    catch { set.delete(client); try { client.close(); } catch { /* ignore */ } }
  }
  if (set.size === 0) clients.delete(userId);
}

export function publishToAllPermitted(db: AppDb, event: string, payload: Record<string, unknown>, predicate: (user: ReturnType<typeof loadAuthUser>) => boolean): void {
  for (const row of db.select({ id: users.id }).from(users).where(eq(users.active, true)).all()) {
    const user = loadAuthUser(db, row.id);
    if (user && predicate(user)) publishToUser(user.id, event, payload);
  }
}

/** 公海新询盘：只推给 customers.view 成员，负载由调用方白名单裁剪。 */
export function publishInquiryNew(db: AppDb, payload: { conversationId: number; contactName: string; country: string; channel: string }): void {
  publishToAllPermitted(db, 'inquiry_new', payload, (user) => Boolean(user && hasPermission(user, 'customers.view') && canAccessOwner(db, user, null)));
}

/** 会话相关事件：按会话 owner 的实时数据范围过滤推给可见成员。 */
export function publishConversationEvent(db: AppDb, conversationId: number, event: string, payload: Record<string, unknown>): void {
  const conv = db.select({ ownerId: conversations.ownerId }).from(conversations).where(eq(conversations.id, conversationId)).get();
  if (!conv) return;
  publishToAllPermitted(db, event, payload, (user) => Boolean(user && hasPermission(user, 'customers.view') && (conv.ownerId === null || canAccessOwner(db, user, conv.ownerId))));
}

export function publishShareHot(db: AppDb, creatorId: number | null, payload: Record<string, unknown>): void {
  publishToAllPermitted(db, 'share_hot', payload, (user) => Boolean(user && hasPermission(user, 'customers.view') && (creatorId === null || canAccessOwner(db, user, creatorId))));
}
