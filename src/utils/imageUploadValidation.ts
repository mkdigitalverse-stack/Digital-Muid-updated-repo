export const ALLOWED_CHECKOUT_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp'
] as const;

export type AllowedCheckoutImageMimeType = (typeof ALLOWED_CHECKOUT_IMAGE_MIME_TYPES)[number];

export const ALLOWED_CHECKOUT_IMAGE_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp'
] as const;

export const CHECKOUT_IMAGE_ACCEPT_ATTR = 'image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp';

export const MAX_CHECKOUT_IMAGE_BYTES = 5 * 1024 * 1024;

const EXTENSION_TO_MIME: Record<string, AllowedCheckoutImageMimeType> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
};

export function detectRasterImageSignature(bytes: Uint8Array): AllowedCheckoutImageMimeType | null {
  if (!bytes || bytes.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

function getLowerFileExtension(fileName: string): string {
  const clean = String(fileName || '').trim();
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx <= 0) return '';
  return clean.slice(dotIdx).toLowerCase();
}

export async function validateCheckoutCoverImageFile(file: File): Promise<{
  valid: boolean;
  detectedMime?: AllowedCheckoutImageMimeType;
  error?: string;
}> {
  if (!file) {
    return { valid: false, error: 'No image file provided.' };
  }

  if (typeof file.size !== 'number' || file.size <= 0) {
    return { valid: false, error: 'Image file is empty. Please upload a valid PNG, JPEG, or WebP image.' };
  }

  if (file.size > MAX_CHECKOUT_IMAGE_BYTES) {
    return { valid: false, error: 'Image exceeds 5MB limit. Please choose a smaller PNG, JPEG, or WebP file.' };
  }

  const ext = getLowerFileExtension(file.name);
  const expectedMimeFromExt = EXTENSION_TO_MIME[ext];
  if (!expectedMimeFromExt) {
    return {
      valid: false,
      error: 'Unsupported image extension. Only .png, .jpg, .jpeg, and .webp files are allowed (SVG is blocked).'
    };
  }

  const declaredMime = String(file.type || '').trim().toLowerCase();
  if (!ALLOWED_CHECKOUT_IMAGE_MIME_TYPES.includes(declaredMime as AllowedCheckoutImageMimeType)) {
    return {
      valid: false,
      error: 'Unsupported image MIME type. Only PNG, JPEG, and WebP images are allowed.'
    };
  }

  if (declaredMime !== expectedMimeFromExt) {
    return {
      valid: false,
      error: `Image extension (${ext}) does not match MIME type (${declaredMime}). Upload rejected.`
    };
  }

  try {
    const headerBuf = await file.slice(0, 16).arrayBuffer();
    const headerBytes = new Uint8Array(headerBuf);
    const detectedMime = detectRasterImageSignature(headerBytes);

    if (!detectedMime) {
      return {
        valid: false,
        error: 'Invalid image file signature. File content must be a valid PNG, JPEG, or WebP image.'
      };
    }

    if (detectedMime !== declaredMime) {
      return {
        valid: false,
        error: `Image file content (${detectedMime}) does not match declared file type (${declaredMime}). Upload rejected.`
      };
    }

    return { valid: true, detectedMime };
  } catch {
    return {
      valid: false,
      error: 'Unable to verify image file contents. Please select a valid PNG, JPEG, or WebP file.'
    };
  }
}
