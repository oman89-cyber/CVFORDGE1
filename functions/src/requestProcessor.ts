import {
  checkRateLimit,
  validateFileMagicBytes,
  MAX_SINGLE_FILE_SIZE,
  MAX_TOTAL_PAYLOAD_SIZE,
  MAX_FILES_PER_BATCH,
} from './security';
import { GeminiService, EXACT_MODEL_ID } from './geminiService';
import type { UploadedFilePayload, PassADocumentResult, ProcessedDocumentSummary } from './types';

export interface ExtractionRequestInput {
  method: string;
  clientIp: string;
  body: unknown;
  apiKey?: string;
}

export interface ExtractionGatewayResult {
  statusCode: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/**
 * Platform-agnostic request processor shared across Firebase Functions,
 * Vercel Serverless Functions (/api/extractCVMultimodal), and Netlify Functions.
 */
export async function processExtractionRequest(
  input: ExtractionRequestInput
): Promise<ExtractionGatewayResult> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  // 1. HTTP Method Gate
  if (input.method !== 'POST') {
    return {
      statusCode: 405,
      headers,
      body: {
        success: false,
        error: 'Method Not Allowed. Only POST requests are accepted.',
      },
    };
  }

  // 2. IP Rate Limiting Gate
  const rateCheck = checkRateLimit(input.clientIp || '127.0.0.1');
  headers['X-RateLimit-Remaining'] = String(rateCheck.remaining);

  if (!rateCheck.allowed) {
    return {
      statusCode: 429,
      headers,
      body: {
        success: false,
        error: 'Too Many Requests. Rate limit exceeded (max 15 requests per 10 minutes per IP).',
      },
    };
  }

  // 3. Parse incoming files from JSON payload
  const files: UploadedFilePayload[] = [];
  const acceptedInputIndices: number[] = [];
  const rejectedDocuments: Array<{ inputIndex: number; fileName: string; format: string; error: string; statusCode: number }> = [];
  let totalPayloadBytes = 0;

  try {
    const bodyObj = (input.body && typeof input.body === 'object') ? input.body as { files?: unknown[] } : null;
    if (bodyObj && Array.isArray(bodyObj.files)) {
      for (let inputIndex = 0; inputIndex < bodyObj.files.length; inputIndex++) {
        const rawFile = bodyObj.files[inputIndex];
        const f = rawFile as Record<string, unknown>;
        const originalName = String(f.originalName || f.name || 'document');
        const format = originalName.split('.').pop() || '';
        const transportMimeType = String(f.transportMimeType || f.mimeType || 'application/pdf');
        const dataBase64 = typeof f.dataBase64 === 'string' ? f.dataBase64 : '';
        const buffer = dataBase64 ? Buffer.from(dataBase64, 'base64') : Buffer.from('');
        totalPayloadBytes += buffer.length;

        if (buffer.length > MAX_SINGLE_FILE_SIZE) {
          if (bodyObj.files.length === 1) {
            return {
              statusCode: 413,
              headers,
              body: {
                success: false,
                error: `File '${originalName}' exceeds the 5MB single file limit.`,
              },
            };
          }
          rejectedDocuments.push({
            inputIndex,
            fileName: originalName,
            format,
            error: `File '${originalName}' exceeds the 5MB single file limit.`,
            statusCode: 413,
          });
          continue;
        }

        const magicCheck = validateFileMagicBytes(buffer, originalName, transportMimeType);
        if (!magicCheck.valid) {
          if (bodyObj.files.length === 1) {
            return {
              statusCode: magicCheck.statusCode || 400,
              headers,
              body: {
                success: false,
                error: magicCheck.error,
              },
            };
          }
          rejectedDocuments.push({
            inputIndex,
            fileName: originalName,
            format,
            error: magicCheck.error || 'Unsupported or corrupted file header.',
            statusCode: magicCheck.statusCode || 400,
          });
          continue;
        }

        acceptedInputIndices.push(inputIndex);
        files.push({
          name: originalName,
          originalName,
          mimeType: String(f.mimeType || transportMimeType),
          transportMimeType,
          size: buffer.length,
          buffer,
        });
      }
    } else {
      return {
        statusCode: 400,
        headers,
        body: {
          success: false,
          error: 'Invalid request body. Expected JSON body with files array containing Base64 payloads.',
        },
      };
    }

    if (files.length === 0 && rejectedDocuments.length > 0) {
      const firstRejected = rejectedDocuments[0];
      return {
        statusCode: firstRejected.statusCode || 400,
        headers,
        body: {
          success: false,
          error: firstRejected.error,
        },
      };
    }

    if (files.length === 0) {
      return {
        statusCode: 400,
        headers,
        body: { success: false, error: 'No files provided for extraction.' },
      };
    }

    if (files.length > MAX_FILES_PER_BATCH) {
      return {
        statusCode: 400,
        headers,
        body: {
          success: false,
          error: `Batch exceeds maximum of ${MAX_FILES_PER_BATCH} documents per extraction session.`,
        },
      };
    }

    if (totalPayloadBytes > MAX_TOTAL_PAYLOAD_SIZE) {
      return {
        statusCode: 413,
        headers,
        body: {
          success: false,
          error: `Aggregate payload (${(totalPayloadBytes / (1024 * 1024)).toFixed(1)}MB) exceeds 30MB limit.`,
        },
      };
    }

    // 4. Execute Gemini Service
    const apiKey = input.apiKey || process.env.GEMINI_API_KEY || '';
    const geminiService = new GeminiService({ apiKey });

    const passAResults: PassADocumentResult[] = [];
    const partialErrors: Array<{ fileName: string; error: string }> = [];
    const documentStatuses: ProcessedDocumentSummary[] = new Array(files.length);

    const CONCURRENCY = 4;
    for (let start = 0; start < files.length; start += CONCURRENCY) {
      const batch = files.slice(start, start + CONCURRENCY);
      const batchOutcomes = await Promise.all(
        batch.map(async (file, offset) => {
          const idx = start + offset;
          const format = file.name.split('.').pop() || '';
          try {
            const passAResult = await geminiService.analyzeDocument(file);
            return { idx, ok: true as const, passAResult, format, fileName: file.name };
          } catch (docErr: unknown) {
            const msg = docErr instanceof Error ? docErr.message : String(docErr);
            if (msg.includes('unavailable for the configured API project') || msg.toLowerCase().includes('api key')) {
              throw docErr;
            }
            return { idx, ok: false as const, error: msg, format, fileName: file.name };
          }
        })
      );

      for (const outcome of batchOutcomes) {
        if (outcome.ok) {
          passAResults.push(outcome.passAResult);
          documentStatuses[outcome.idx] = {
            fileName: outcome.fileName,
            format: outcome.format,
            documentType: outcome.passAResult.documentType,
            status: 'success',
          };
        } else {
          partialErrors.push({ fileName: outcome.fileName, error: outcome.error });
          documentStatuses[outcome.idx] = {
            fileName: outcome.fileName,
            format: outcome.format,
            documentType: 'other',
            status: 'error',
            error: outcome.error,
          };
        }
      }
    }

    if (passAResults.length === 0) {
      return {
        statusCode: 422,
        headers,
        body: {
          success: false,
          error: `All ${files.length} documents failed during Pass A analysis. Errors: ${JSON.stringify(partialErrors)}`,
        },
      };
    }

    const consolidated = await geminiService.consolidateDocuments(passAResults);
    const orderedStatuses: ProcessedDocumentSummary[] = new Array(
      acceptedInputIndices.length + rejectedDocuments.length
    );
    documentStatuses.forEach((docStatus, idx) => {
      const inputIndex = acceptedInputIndices[idx];
      orderedStatuses[inputIndex] = docStatus;
    });
    rejectedDocuments.forEach((rd) => {
      orderedStatuses[rd.inputIndex] = {
        fileName: rd.fileName,
        format: rd.format,
        documentType: 'other',
        status: 'error',
        error: rd.error,
      };
    });
    consolidated.processedDocuments = orderedStatuses.filter(Boolean);

    if (rejectedDocuments.length > 0) {
      rejectedDocuments.forEach((rd) => {
        consolidated.warnings.push({
          field: 'document',
          message: `Document '${rd.fileName}' was skipped: ${rd.error}`,
          severity: 'warning',
          sourceFile: rd.fileName,
        });
      });
    }
    if (partialErrors.length > 0) {
      partialErrors.forEach((pe) => {
        consolidated.warnings.push({
          field: 'document',
          message: `Document '${pe.fileName}' could not be analyzed by AI: ${pe.error}`,
          severity: 'warning',
          sourceFile: pe.fileName,
        });
      });
    }

    return {
      statusCode: 200,
      headers,
      body: {
        success: true,
        model: EXACT_MODEL_ID,
        data: consolidated,
      },
    };
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    return {
      statusCode: 500,
      headers,
      body: {
        success: false,
        model: EXACT_MODEL_ID,
        error: errorMsg,
      },
    };
  } finally {
    files.forEach((f) => {
      delete f.buffer;
      delete f.dataBase64;
    });
    files.length = 0;
  }
}
