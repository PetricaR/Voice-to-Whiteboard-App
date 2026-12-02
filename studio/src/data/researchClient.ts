/**
 * Browser client for `/api/research/extract`: prepares a parsed `.docx`
 * (including downscaling oversized embedded images when running in a browser)
 * and asks the studio server to run multimodal Gemini extraction.
 */
import type { ParsedDocx, ParsedDocxImage } from '../projects/docxParser';
import { bytesToBase64 } from '../projects/projectFile';
import type {
  ResearchExtractRequest,
  ResearchExtractResponse,
  ResearchImagePayload,
} from '../projects/researchTypes';

const MAX_CLIENT_IMAGES = 10;
const DOWNSCALE_THRESHOLD_BYTES = 1_200_000;
const MAX_IMAGE_DIM = 1600;

export class ResearchApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ResearchApiError';
  }
}

/** Downscales oversized images in the browser so uploads stay fast while keeping chart labels crisp. */
async function encodeImageForApi(img: ParsedDocxImage): Promise<{ mimeType: string; base64: string }> {
  if (
    img.bytes.byteLength <= DOWNSCALE_THRESHOLD_BYTES ||
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof createImageBitmap !== 'function'
  ) {
    return { mimeType: img.mimeType, base64: bytesToBase64(img.bytes) };
  }
  try {
    const copy = new Uint8Array(img.bytes.byteLength);
    copy.set(img.bytes);
    const blob = new Blob([copy.buffer], { type: img.mimeType });
    const bitmap = await createImageBitmap(blob);
    try {
      const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(bitmap.width, bitmap.height));
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return { mimeType: img.mimeType, base64: bytesToBase64(img.bytes) };
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(bitmap, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
      const comma = dataUrl.indexOf(',');
      if (comma > 0) {
        return { mimeType: 'image/jpeg', base64: dataUrl.slice(comma + 1) };
      }
    } finally {
      bitmap.close();
    }
  } catch {
    // Fall back to original image bytes
  }
  return { mimeType: img.mimeType, base64: bytesToBase64(img.bytes) };
}

export async function prepareResearchExtractRequest(
  parsed: ParsedDocx,
  opts: { focusPrompt?: string } = {},
): Promise<ResearchExtractRequest> {
  const images: ResearchImagePayload[] = [];
  for (const img of parsed.images.slice(0, MAX_CLIENT_IMAGES)) {
    const encoded = await encodeImageForApi(img);
    images.push({
      index: img.index,
      fileName: img.fileName,
      mimeType: encoded.mimeType,
      base64: encoded.base64,
      sectionHeading: img.sectionHeading,
      surroundingText: img.surroundingText,
      ...(img.altText ? { altText: img.altText } : {}),
    });
  }

  return {
    fileName: parsed.fileName,
    title: parsed.title,
    ...(parsed.subtitle ? { subtitle: parsed.subtitle } : {}),
    promptMarkdown: parsed.promptMarkdown,
    tables: parsed.tables.map((t) => ({
      index: t.index,
      sectionHeading: t.sectionHeading,
      ...(t.caption ? { caption: t.caption } : {}),
      columns: t.columns,
      rows: t.rows,
    })),
    images,
    citationsCount: parsed.citations.length,
    sampleCitations: parsed.citations.slice(0, 35),
    ...(opts.focusPrompt?.trim() ? { focusPrompt: opts.focusPrompt.trim() } : {}),
  };
}

export async function requestResearchExtraction(
  payload: ResearchExtractRequest,
  opts: { signal?: AbortSignal } = {},
): Promise<ResearchExtractResponse> {
  const res = await fetch('/api/research/extract', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
    signal: opts.signal,
  });

  const text = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    // non-JSON error
  }

  if (!res.ok) {
    throw new ResearchApiError(
      res.status,
      typeof data?.error === 'string' ? data.error : 'upstream',
      typeof data?.message === 'string' ? data.message : `Research extraction failed (HTTP ${res.status}).`,
    );
  }
  if (!data?.blueprint) {
    throw new ResearchApiError(502, 'invalid-output', 'The studio server returned an empty research blueprint.');
  }
  return data as ResearchExtractResponse;
}
