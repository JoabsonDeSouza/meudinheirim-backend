/** Image rules of the extraction endpoint (openapi-contrato.yaml): JPEG, PNG or WebP, up to 2 MB. */
export const extractionMaxImageBytes = 2 * 1024 * 1024;

export const extractionImageContentTypes = ['image/jpeg', 'image/png', 'image/webp'] as const;

export type ExtractionImageContentType = (typeof extractionImageContentTypes)[number];

export function isExtractionImageContentType(value: string): value is ExtractionImageContentType {
  return (extractionImageContentTypes as readonly string[]).includes(value);
}

/** Media type from a Content-Type header, without parameters and in lower case. */
export function mediaTypeOf(contentType: string | undefined): string {
  return (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

/** Checks the file signature, so the bytes match the declared type before anything goes to the provider. */
export function matchesImageSignature(data: Uint8Array, contentType: ExtractionImageContentType): boolean {
  if (contentType === 'image/jpeg') {
    return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  }
  if (contentType === 'image/png') {
    const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    return data.length >= pngSignature.length && pngSignature.every((byte, index) => data[index] === byte);
  }
  return data.length >= 12 && asciiAt(data, 0, 4) === 'RIFF' && asciiAt(data, 8, 12) === 'WEBP';
}

function asciiAt(data: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...data.subarray(start, end));
}
