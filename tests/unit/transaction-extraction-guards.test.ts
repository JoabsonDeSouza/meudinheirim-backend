import { describe, expect, it } from 'vitest';

import {
  extractionMaxImageBytes,
  matchesImageSignature,
  mediaTypeOf,
} from '../../src/modules/transaction-extraction/extraction-image.js';
import { ExtractionQuota } from '../../src/modules/transaction-extraction/extraction-quota.js';

function bytesOf(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

describe('extraction image signature', () => {
  it('accepts JPEG, PNG and WebP by their file signature', () => {
    expect(matchesImageSignature(bytesOf(0xff, 0xd8, 0xff, 0xe0, 0x00), 'image/jpeg')).toBe(true);
    expect(matchesImageSignature(bytesOf(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00), 'image/png')).toBe(true);
    const webp = new TextEncoder().encode('RIFF\u0000\u0000\u0000\u0000WEBPVP8 ');
    expect(matchesImageSignature(webp, 'image/webp')).toBe(true);
  });

  it('rejects bytes that do not match the declared type', () => {
    expect(matchesImageSignature(bytesOf(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), 'image/jpeg')).toBe(false);
    expect(matchesImageSignature(bytesOf(0xff, 0xd8, 0xff, 0xe0), 'image/png')).toBe(false);
    expect(matchesImageSignature(new TextEncoder().encode('RIFF\u0000\u0000\u0000\u0000AVI LIST'), 'image/webp')).toBe(false);
  });

  it('rejects truncated files', () => {
    expect(matchesImageSignature(bytesOf(0xff, 0xd8), 'image/jpeg')).toBe(false);
    expect(matchesImageSignature(bytesOf(0x89, 0x50, 0x4e), 'image/png')).toBe(false);
    expect(matchesImageSignature(new Uint8Array(0), 'image/webp')).toBe(false);
  });

  it('keeps the 2 MB limit from the contract', () => {
    expect(extractionMaxImageBytes).toBe(2097152);
  });
});

describe('media type header', () => {
  it('drops parameters and lowercases the type', () => {
    expect(mediaTypeOf('Image/JPEG; charset=binary')).toBe('image/jpeg');
    expect(mediaTypeOf(undefined)).toBe('');
  });
});

describe('ExtractionQuota', () => {
  it('allows 4 extractions per user per civil day and blocks the 5th', () => {
    let instant = '2026-12-29T15:00:00.000Z';
    const quota = new ExtractionQuota({ now: () => new Date(instant) });

    expect([1, 2, 3, 4].map(() => quota.tryConsume('user-a'))).toEqual([true, true, true, true]);
    expect(quota.tryConsume('user-a')).toBe(false);

    instant = '2026-12-29T23:30:00.000Z';
    expect(quota.tryConsume('user-a')).toBe(false);
  });

  it('counts each user separately', () => {
    const quota = new ExtractionQuota({ now: () => new Date('2026-12-29T15:00:00.000Z') });
    for (let index = 0; index < 4; index += 1) {
      expect(quota.tryConsume('user-a')).toBe(true);
    }
    expect(quota.tryConsume('user-a')).toBe(false);
    expect(quota.tryConsume('user-b')).toBe(true);
  });

  it('resets at the start of the next civil day in America/Sao_Paulo', () => {
    let instant = '2026-12-29T02:30:00.000Z';
    const quota = new ExtractionQuota({ now: () => new Date(instant) });
    for (let index = 0; index < 4; index += 1) {
      expect(quota.tryConsume('user-a')).toBe(true);
    }
    expect(quota.tryConsume('user-a')).toBe(false);

    // 02:30 UTC on 29 Dec is still 28 Dec in São Paulo (UTC-3); 03:30 UTC is 29 Dec 00:30 there.
    instant = '2026-12-29T03:30:00.000Z';
    expect(quota.tryConsume('user-a')).toBe(true);
  });

  it('honours a custom limit', () => {
    const quota = new ExtractionQuota({ limit: 1, now: () => new Date('2026-12-29T15:00:00.000Z') });
    expect(quota.tryConsume('user-a')).toBe(true);
    expect(quota.tryConsume('user-a')).toBe(false);
  });
});
