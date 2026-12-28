import { randomUUID } from 'node:crypto';
import { MAIN_TENANT } from './fsg/tenant.js';
import { slykGet } from './slyk-client.js';

async function getFsg() {
  const { getOptimismFsg } = await import('./get-optimism-fsg.mjs');
  return getOptimismFsg();
}

export type AppGroup = {
  id: string;
  name: string;
  ownerUserId: string;
  memberIds: string[];
  members?: { id: string; name?: string; email?: string }[];
  createdAt?: string;
  updatedAt?: string;
};

export async function listAppGroups(): Promise<AppGroup[]> {
  const fsg = await getFsg();
  const rows = await fsg.store.queryItems(MAIN_TENANT, 'GROUP');
  return rows.map((row: AppGroup) => ({
    id: row.id,
    name: row.name,
    ownerUserId: row.ownerUserId,
    memberIds: row.memberIds || [],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }));
}

async function verifyMemberIds(memberIds: string[]) {
  // Server-side apikey (not end-user Bearer) — matches FAM/admin patterns for user lookup.
  const unique = [...new Set(memberIds.filter((id) => typeof id === 'string' && id))];
  const members = [];
  for (const id of unique) {
    const user = await slykGet(`/users/${id}`);
    if (!user?.id) {
      const err = new Error(`Unknown member user: ${id}`) as Error & { status?: number };
      err.status = 400;
      throw err;
    }
    members.push({ id: user.id, name: user.name, email: user.email });
  }
  return members;
}

export async function createAppGroup(opts: {
  name: string;
  ownerUserId: string;
  memberIds?: string[];
  token?: string;
}): Promise<AppGroup> {
  void opts.token;
  const name = String(opts.name || '').trim().slice(0, 120);
  if (!name) {
    const err = new Error('Group name required') as Error & { status?: number };
    err.status = 400;
    throw err;
  }
  const memberIds = [...new Set([opts.ownerUserId, ...(opts.memberIds || [])])];
  await verifyMemberIds(memberIds);

  const fsg = await getFsg();
  const id = randomUUID();
  const saved = await fsg.store.putItem(MAIN_TENANT, 'GROUP', id, {
    name,
    ownerUserId: opts.ownerUserId,
    memberIds,
  });
  return {
    id: saved.id,
    name: saved.name,
    ownerUserId: saved.ownerUserId,
    memberIds: saved.memberIds,
    createdAt: saved.createdAt,
    updatedAt: saved.updatedAt,
  };
}

export async function hydrateGroupMembers(group: AppGroup, _token?: string): Promise<AppGroup> {
  void _token;
  const members = await verifyMemberIds(group.memberIds);
  return { ...group, members };
}