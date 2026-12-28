import { createHash } from 'node:crypto';

import { prisma } from '../../shared/db/prisma.js';

export const PROFILE_PHOTO_CONTENT_TYPE = 'image/jpeg';
/** The mobile app crops to a square of at most 512x512 at JPEG quality 0.8, so 512 KB is a safe ceiling. */
export const PROFILE_PHOTO_MAX_BYTES = 512 * 1024;

export interface ProfilePhotoMeta {
  readonly updatedAt: Date;
  readonly sizeBytes: number;
  readonly contentType: string;
  readonly sha256: string;
}

/** Checks the JPEG start-of-image marker (FF D8 FF) so arbitrary bytes are not stored as a photo. */
export function isJpeg(data: Buffer): boolean {
  return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
}

export async function upsertProfilePhoto(userId: string, data: Buffer): Promise<ProfilePhotoMeta> {
  const sha256 = createHash('sha256').update(data).digest('hex');
  // Prisma's Bytes field takes a Uint8Array backed by a plain ArrayBuffer; a copy satisfies that type.
  const bytes = new Uint8Array(data);
  return prisma.userProfilePhoto.upsert({
    where: { userId },
    create: {
      userId,
      contentType: PROFILE_PHOTO_CONTENT_TYPE,
      data: bytes,
      sizeBytes: data.length,
      sha256,
    },
    update: {
      contentType: PROFILE_PHOTO_CONTENT_TYPE,
      data: bytes,
      sizeBytes: data.length,
      sha256,
    },
    select: { updatedAt: true, sizeBytes: true, contentType: true, sha256: true },
  });
}

export async function getProfilePhoto(userId: string): Promise<{ data: Buffer; contentType: string; sha256: string } | null> {
  const row = await prisma.userProfilePhoto.findUnique({
    where: { userId },
    select: { data: true, contentType: true, sha256: true },
  });
  if (!row) return null;
  return { data: Buffer.from(row.data), contentType: row.contentType, sha256: row.sha256 };
}

/** Returns true when a photo existed and was removed. */
export async function deleteProfilePhoto(userId: string): Promise<boolean> {
  const result = await prisma.userProfilePhoto.deleteMany({ where: { userId } });
  return result.count > 0;
}
