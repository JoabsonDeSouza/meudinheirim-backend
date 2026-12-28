import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import type { prisma as PrismaInstance } from '../../src/shared/db/prisma.js';
import { disposeBootstrapTestDb, getBootstrapTestDb } from '../helpers/db-context.js';

const PATH = '/v1/users/me/photo';
const AUTH_A = { authorization: 'Bearer profile-photo-user-a' };
const AUTH_B = { authorization: 'Bearer profile-photo-user-b' };
const AUTH_C = { authorization: 'Bearer profile-photo-user-c' };

type InjectResponse = Awaited<ReturnType<FastifyInstance['inject']>>;
type PrismaClient = typeof PrismaInstance;

let app: FastifyInstance;

async function db(): Promise<PrismaClient> {
  const { prisma } = await import('../../src/shared/db/prisma.js');
  return prisma;
}

/** Minimal JPEG-looking payload: SOI marker FF D8 FF followed by filler bytes. */
function jpegBytes(fill: number): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1024, fill)]);
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

async function putPhoto(headers: Record<string, string>, payload: Buffer): Promise<InjectResponse> {
  return app.inject({
    method: 'PUT',
    url: PATH,
    headers: { ...headers, 'content-type': 'image/jpeg' },
    payload,
  });
}

beforeAll(async () => {
  await getBootstrapTestDb();
  const { setTokenVerifier } = await import('../../src/shared/auth/token-verifier.js');
  const { bootstrapAuthenticatedUser } = await import('../../src/shared/auth/bootstrap.js');
  const { createTestApp } = await import('../helpers/app.js');
  setTokenVerifier({
    verify: async (token: string) => ({ uid: token, email: `${token}@example.com`, emailVerified: true }),
  });
  await bootstrapAuthenticatedUser('profile-photo-user-a', 'profile-photo-user-a@example.com');
  await bootstrapAuthenticatedUser('profile-photo-user-b', 'profile-photo-user-b@example.com');
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
  await disposeBootstrapTestDb();
});

describe('profile photo /v1/users/me/photo', () => {
  it('uploads a JPEG and reports size and checksum', async () => {
    const data = jpegBytes(1);
    const res = await putPhoto(AUTH_A, data);

    expect(res.statusCode).toBe(200);
    const body = res.json() as { success: boolean; data: { sizeBytes: number; contentType: string; sha256: string; updatedAt: string } };
    expect(body.success).toBe(true);
    expect(body.data.sizeBytes).toBe(data.length);
    expect(body.data.contentType).toBe('image/jpeg');
    expect(body.data.sha256).toBe(sha256Hex(data));
    expect(Number.isNaN(Date.parse(body.data.updatedAt))).toBe(false);
  });

  it('returns the stored bytes as image/jpeg with ETag, and 304 when the ETag matches', async () => {
    const data = jpegBytes(1);
    const res = await app.inject({ method: 'GET', url: PATH, headers: AUTH_A });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.headers['cache-control']).toBe('private, no-cache');
    expect(res.headers.etag).toBe(`"${sha256Hex(data)}"`);
    expect(Buffer.compare(res.rawPayload, data)).toBe(0);

    const notModified = await app.inject({
      method: 'GET',
      url: PATH,
      headers: { ...AUTH_A, 'if-none-match': `"${sha256Hex(data)}"` },
    });
    expect(notModified.statusCode).toBe(304);
  });

  it('replaces the previous photo and keeps a single row per user', async () => {
    const replacement = jpegBytes(2);
    const res = await putPhoto(AUTH_A, replacement);
    expect(res.statusCode).toBe(200);

    const got = await app.inject({ method: 'GET', url: PATH, headers: AUTH_A });
    expect(Buffer.compare(got.rawPayload, replacement)).toBe(0);

    const prisma = await db();
    const user = await prisma.user.findUnique({ where: { firebaseUid: 'profile-photo-user-a' }, select: { id: true } });
    const rows = await prisma.userProfilePhoto.count({ where: { userId: user?.id ?? '' } });
    expect(rows).toBe(1);
  });

  it('rejects bytes that are not a JPEG with 400 and keeps the stored photo', async () => {
    const before = await app.inject({ method: 'GET', url: PATH, headers: AUTH_A });
    const res = await putPhoto(AUTH_A, Buffer.from('%PDF-1.4 not an image'));
    expect(res.statusCode).toBe(400);

    const after = await app.inject({ method: 'GET', url: PATH, headers: AUTH_A });
    expect(Buffer.compare(after.rawPayload, before.rawPayload)).toBe(0);
  });

  it('rejects other content types with 415', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: PATH,
      headers: { ...AUTH_A, 'content-type': 'image/png' },
      payload: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(64, 0)]),
    });
    expect(res.statusCode).toBe(415);
  });

  it('rejects bodies above 512 KB with 413', async () => {
    const tooBig = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(512 * 1024, 0)]);
    const res = await putPhoto(AUTH_A, tooBig);
    expect(res.statusCode).toBe(413);
  });

  it('requires authentication', async () => {
    const put = await putPhoto({}, jpegBytes(3));
    expect(put.statusCode).toBe(401);

    const get = await app.inject({ method: 'GET', url: PATH });
    expect(get.statusCode).toBe(401);

    const del = await app.inject({ method: 'DELETE', url: PATH });
    expect(del.statusCode).toBe(401);
  });

  it('never exposes another user photo: user B gets 404 while user A has one', async () => {
    const res = await app.inject({ method: 'GET', url: PATH, headers: AUTH_B });
    expect(res.statusCode).toBe(404);
  });

  it('returns 404 when there is no photo', async () => {
    const res = await app.inject({ method: 'GET', url: PATH, headers: AUTH_B });
    expect(res.statusCode).toBe(404);
  });

  it('deletes the photo, then reports deleted=false on a second delete', async () => {
    const first = await app.inject({ method: 'DELETE', url: PATH, headers: AUTH_A });
    expect(first.statusCode).toBe(200);
    expect((first.json() as { data: { deleted: boolean } }).data.deleted).toBe(true);

    const gone = await app.inject({ method: 'GET', url: PATH, headers: AUTH_A });
    expect(gone.statusCode).toBe(404);

    const second = await app.inject({ method: 'DELETE', url: PATH, headers: AUTH_A });
    expect(second.statusCode).toBe(200);
    expect((second.json() as { data: { deleted: boolean } }).data.deleted).toBe(false);
  });

  it('removes the photo row when the user is deleted (cascade)', async () => {
    const { bootstrapAuthenticatedUser } = await import('../../src/shared/auth/bootstrap.js');
    const user = await bootstrapAuthenticatedUser('profile-photo-user-c', 'profile-photo-user-c@example.com');
    const upload = await putPhoto(AUTH_C, jpegBytes(4));
    expect(upload.statusCode).toBe(200);

    const prisma = await db();
    const before = await prisma.userProfilePhoto.count({ where: { userId: user.userId } });
    expect(before).toBe(1);

    await prisma.user.delete({ where: { id: user.userId } });
    const after = await prisma.userProfilePhoto.count({ where: { userId: user.userId } });
    expect(after).toBe(0);
  });
});
