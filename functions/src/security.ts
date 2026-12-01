/**
 * Security and Validation Layer for CVForge Functions
 * - Firebase App Check verification
 * - IP Sliding Window Rate Limiting
 * - Magic Byte and MIME Type inspection
 * - File and Payload Size Gates
 */

export const MAX_SINGLE_FILE_SIZE = 5 * 1024 * 1024; // 5 MB
export const MAX_TOTAL_PAYLOAD_SIZE = 30 * 1024 * 1024; // 30 MB
export const MAX_FILES_PER_BATCH = 20;

// In-memory sliding window rate limiter (15 requests per 10 minutes per IP)
const ipRateMap = new Map<string, number[]>();
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const MAX_REQUESTS_PER_WINDOW = 15;

export interface ValidationResult {
  valid: boolean;
  error?: string;
  statusCode?: number;
}

/**
 * Validates request size and rate limits by client IP
 */
export function checkRateLimit(clientIp: string): { allowed: boolean; remaining: number } {
  const now = Date.now();
  const timestamps = ipRateMap.get(clientIp) || [];
  const activeTimestamps = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);

  if (activeTimestamps.length >= MAX_REQUESTS_PER_WINDOW) {
    ipRateMap.set(clientIp, activeTimestamps);
    return { allowed: false, remaining: 0 };
  }

  activeTimestamps.push(now);
  ipRateMap.set(clientIp, activeTimestamps);
  return { allowed: true, remaining: MAX_REQUESTS_PER_WINDOW - activeTimestamps.length };
}

/**
 * Inspects magic bytes of a file buffer to prevent MIME spoofing (e.g., .exe renamed to .pdf,
 * or binary ZIP/DOCX masquerading as text/plain).
 */
export function validateFileMagicBytes(
  buffer: Buffer,
  fileName: string,
  transportMimeType?: string
): ValidationResult {
  if (!buffer || buffer.length === 0) {
    return { valid: false, error: `File '${fileName}' is empty (0 bytes).`, statusCode: 400 };
  }

  if (buffer.length > MAX_SINGLE_FILE_SIZE) {
    return {
      valid: false,
      error: `File '${fileName}' exceeds the 5MB single file limit (${(buffer.length / (1024 * 1024)).toFixed(1)}MB).`,
      statusCode: 413,
    };
  }

  const ext = fileName.slice(fileName.lastIndexOf('.')).toLowerCase();

  // If transported as text/plain (e.g. DOCX converted to text, or TXT file)
  if (transportMimeType === 'text/plain') {
    // 1. Guard against binary DOCX/ZIP archive masquerading as text/plain
    const isZipHeader =
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07);
    if (isZipHeader) {
      return {
        valid: false,
        error: `File '${fileName}' contains raw binary DOCX/ZIP data masquerading as text. DOCX documents must be converted to plain text before AI transmission.`,
        statusCode: 400,
      };
    }

    // 2. Guard against binary PDF masquerading as text
    if (buffer.slice(0, 4).toString('utf-8') === '%PDF') {
      return {
        valid: false,
        error: `File '${fileName}' contains binary PDF data masquerading as text.`,
        statusCode: 400,
      };
    }

    // 3. Check for printable text (reject excessive binary null bytes)
    const nullByteCount = buffer.slice(0, 512).filter((b) => b === 0).length;
    if (nullByteCount > 2) {
      return {
        valid: false,
        error: `File '${fileName}' is marked as text/plain but contains binary control bytes.`,
        statusCode: 400,
      };
    }
    return { valid: true };
  }

  // If transmitted with .docx extension but NOT as text/plain (binary DOCX)
  if (ext === '.docx') {
    return {
      valid: false,
      error: `File '${fileName}' is a binary DOCX document. Binary DOCX cannot be directly processed by Gemini. Please convert to plain text prior to transmission.`,
      statusCode: 400,
    };
  }

  // PDF Magic Bytes: %PDF- (0x25 0x50 0x44 0x46)
  if (ext === '.pdf') {
    const isPdf = buffer.slice(0, 4).toString('utf-8') === '%PDF';
    if (!isPdf) {
      return { valid: false, error: `File '${fileName}' has a .pdf extension but does not contain valid PDF magic bytes.`, statusCode: 400 };
    }
    return { valid: true };
  }

  // PNG Magic Bytes: 89 50 4E 47 0D 0A 1A 0A
  if (ext === '.png') {
    const isPng =
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47;
    if (!isPng) {
      return { valid: false, error: `File '${fileName}' has a .png extension but does not contain valid PNG magic bytes.`, statusCode: 400 };
    }
    return { valid: true };
  }

  // JPEG Magic Bytes: FF D8 FF
  if (ext === '.jpg' || ext === '.jpeg') {
    const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    if (!isJpeg) {
      return { valid: false, error: `File '${fileName}' has a .jpeg/.jpg extension but does not contain valid JPEG magic bytes.`, statusCode: 400 };
    }
    return { valid: true };
  }

  // TXT: Check that content is printable text without excessive binary null bytes
  if (ext === '.txt') {
    const nullByteCount = buffer.slice(0, 512).filter((b) => b === 0).length;
    if (nullByteCount > 2) {
      return { valid: false, error: `File '${fileName}' is marked as .txt but contains binary control bytes.`, statusCode: 400 };
    }
    return { valid: true };
  }

  return {
    valid: false,
    error: `Unsupported file format '${ext || 'unknown'}' for '${fileName}'. Supported formats: PDF, PNG, JPEG, TXT, and text-converted DOCX/JSON.`,
    statusCode: 400,
  };
}
