import type { FastifyInstance } from 'fastify';
import { authMiddleware, getAuthUser } from '../../shared/middleware/auth.middleware.js';
import { getUserByFirebaseUid } from '../../shared/middleware/authorization.middleware.js';
import { prisma } from '../../shared/db/prisma.js';
import { BadRequestError, NotFoundError } from '../../shared/errors/index.js';
import {
  PROFILE_PHOTO_CONTENT_TYPE,
  PROFILE_PHOTO_MAX_BYTES,
  deleteProfilePhoto,
  getProfilePhoto,
  isJpeg,
  upsertProfilePhoto,
} from './profile-photo.service.js';

/**
 * Profile photo of the authenticated user: PUT/GET/DELETE /v1/users/me/photo.
 * Owner is always the caller (resolved from the Firebase token); there is no way to address another user's photo.
 */
export async function userProfilePhotoRoutes(app: FastifyInstance): Promise<void> {
  // Raw JPEG bodies only. Fastify answers 415 for other types and 413 above the size limit before the handler runs.
  app.addContentTypeParser(
    PROFILE_PHOTO_CONTENT_TYPE,
    { parseAs: 'buffer', bodyLimit: PROFILE_PHOTO_MAX_BYTES },
    (_request, body, done) => {
      done(null, body);
    },
  );

  app.put(
    '/me/photo',
    {
      schema: {
        description: 'Upload or replace the profile photo. Body is the raw JPEG (Content-Type: image/jpeg), max 512 KB.',
        tags: ['Users'],
        security: [{ bearerAuth: [] }],
      },
      preHandler: authMiddleware(),
    },
    async (request, reply) => {
      const authUser = getAuthUser(request);
      const data: unknown = request.body;
      if (!Buffer.isBuffer(data) || data.length === 0) {
        throw new BadRequestError('Profile photo body is empty');
      }
      if (!isJpeg(data)) {
        throw new BadRequestError('Profile photo must be a JPEG image');
      }

      const user = await getUserByFirebaseUid(authUser.uid, authUser.email);
      const photo = await upsertProfilePhoto(user.id, data);

      return reply.status(200).send({
        success: true,
        data: {
          updatedAt: photo.updatedAt.toISOString(),
          sizeBytes: photo.sizeBytes,
          contentType: photo.contentType,
          sha256: photo.sha256,
        },
      });
    },
  );

  app.get(
    '/me/photo',
    {
      schema: {
        description: 'Return the profile photo of the authenticated user as image/jpeg. 404 when there is none.',
        tags: ['Users'],
        security: [{ bearerAuth: [] }],
      },
      preHandler: authMiddleware(),
    },
    async (request, reply) => {
      const authUser = getAuthUser(request);
      const user = await prisma.user.findUnique({
        where: { firebaseUid: authUser.uid },
        select: { id: true },
      });
      if (!user) throw new NotFoundError('Profile photo');

      const photo = await getProfilePhoto(user.id);
      if (!photo) throw new NotFoundError('Profile photo');

      const etag = `"${photo.sha256}"`;
      reply.header('ETag', etag);
      reply.header('Cache-Control', 'private, no-cache');
      if (request.headers['if-none-match'] === etag) {
        return reply.status(304).send();
      }
      return reply.type(photo.contentType).status(200).send(photo.data);
    },
  );

  app.delete(
    '/me/photo',
    {
      schema: {
        description: 'Remove the profile photo of the authenticated user. Returns deleted=false when there was none.',
        tags: ['Users'],
        security: [{ bearerAuth: [] }],
      },
      preHandler: authMiddleware(),
    },
    async (request, reply) => {
      const authUser = getAuthUser(request);
      const user = await prisma.user.findUnique({
        where: { firebaseUid: authUser.uid },
        select: { id: true },
      });
      if (!user) throw new NotFoundError('User');

      const deleted = await deleteProfilePhoto(user.id);
      return reply.status(200).send({ success: true, data: { deleted } });
    },
  );
}
