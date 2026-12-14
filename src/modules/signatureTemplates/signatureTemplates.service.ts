import type { OrderDocumentKind, Prisma } from '@prisma/client';
import { AppError } from '../../utils/httpError.js';
import { sniffImage, sniffPdf } from '../../utils/imageSniff.js';
import { KIND_SLUGS } from '../../schemas/orderDoc.schema.js';
import { signatureFieldsSchema } from '../../schemas/signatureTemplate.schema.js';
import type { PutTemplateInput } from '../../schemas/signatureTemplate.schema.js';
// The sample copy lives in the same private bucket as the documents it was taken
// from; a second Supabase helper aimed at that bucket would only drift.
import * as storage from '../orderDocs/orderDocs.storage.js';
import type { SignatureField } from '../orderDocs/orderDocs.stamp.js';
import * as repo from './signatureTemplates.repository.js';

/**
 * Per-client signature templates: the boxes on a client's own release letter or
 * bill of lading where a signature, printed name and date belong, so a signed
 * copy can be stamped in place. One template per (client, kind).
 *
 * The sample file is kept only so the console can show the page the boxes were
 * drawn on; stamping never reads it.
 */

export interface TemplateDto {
  kind: OrderDocumentKind;
  fields: SignatureField[];
  sampleUrl: string | null;
  sampleMime: string | null;
  updatedAt: string;
}

type TemplateRow = NonNullable<Awaited<ReturnType<typeof repo.findOne>>>;

const SAMPLE_MIMES = new Set(['application/pdf', 'image/png', 'image/jpeg']);

/** The URL slug for a kind, from the one slug map — never a second copy of it. */
function slugOf(kind: OrderDocumentKind): string {
  const slug = Object.keys(KIND_SLUGS).find((s) => KIND_SLUGS[s] === kind);
  if (!slug) throw new Error(`No slug for document kind ${kind}`);
  return slug;
}

function samplePathFor(clientId: string, kind: OrderDocumentKind, ext: string): string {
  return `templates/${clientId}/${slugOf(kind)}-sample.${ext}`;
}

/** Stored JSON is trusted only after it passes the same schema a write does. */
function parseFields(raw: unknown): SignatureField[] | null {
  const parsed = signatureFieldsSchema.safeParse(raw);
  return parsed.success ? (parsed.data as SignatureField[]) : null;
}

async function toDto(row: TemplateRow): Promise<TemplateDto> {
  return {
    kind: row.kind,
    fields: parseFields(row.fields) ?? [],
    sampleUrl: await storage.signedUrl(row.samplePath),
    sampleMime: row.sampleMime,
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function requireClient(clientId: string): Promise<void> {
  if (!(await repo.clientExists(clientId))) throw AppError.notFound('Client not found');
}

/**
 * Store a new sample and point the template at it. Storage first, then the row,
 * then delete the old object — and only when it is a different path, since the
 * path is deterministic and an upload of the same type has just overwritten it.
 */
async function storeSample(
  clientId: string,
  kind: OrderDocumentKind,
  body: Buffer,
  mime: string,
  ext: string,
  userId: string | null,
  fields?: SignatureField[],
): Promise<TemplateRow> {
  const previous = await repo.findOne(clientId, kind);
  const path = samplePathFor(clientId, kind, ext);
  await storage.uploadObject(path, body, mime);

  const row = await repo.upsert(clientId, kind, {
    ...(fields ? { fields: fields as unknown as Prisma.InputJsonValue } : {}),
    samplePath: path,
    sampleMime: mime,
    updatedByUserId: userId,
  });

  if (previous?.samplePath && previous.samplePath !== path) {
    await storage.removeObjects([previous.samplePath]);
  }
  return row;
}

export async function list(clientId: string): Promise<{ templates: TemplateDto[] }> {
  await requireClient(clientId);
  const rows = await repo.listForClient(clientId);
  return { templates: await Promise.all(rows.map(toDto)) };
}

export async function put(
  clientId: string,
  kind: OrderDocumentKind,
  input: PutTemplateInput,
  userId: string | null,
): Promise<TemplateDto> {
  await requireClient(clientId);
  const fields = input.fields as SignatureField[];

  if (!input.sampleFromDocumentId) {
    const row = await repo.upsert(clientId, kind, {
      fields: fields as unknown as Prisma.InputJsonValue,
      updatedByUserId: userId,
    });
    return toDto(row);
  }

  const doc = await repo.findOrderDocument(input.sampleFromDocumentId);
  if (!doc || doc.consignment.clientId !== clientId || doc.kind !== kind) {
    throw new AppError(
      422,
      'SAMPLE_DOCUMENT_MISMATCH',
      'That document is not a document of this kind for this client',
    );
  }

  const bytes = await storage.downloadObject(doc.path);
  if (!bytes) throw AppError.badRequest('Could not read the sample document from storage');
  const sniffed = sniffPdf(bytes) ?? sniffImage(bytes);
  const mime = sniffed?.mime ?? doc.mime;
  const ext = sniffed?.ext ?? (doc.path.split('.').pop() || 'bin');

  return toDto(await storeSample(clientId, kind, bytes, mime, ext, userId, fields));
}

export async function putSample(
  clientId: string,
  kind: OrderDocumentKind,
  file: Express.Multer.File | undefined,
  userId: string | null,
): Promise<TemplateDto> {
  await requireClient(clientId);
  if (!file) throw AppError.badRequest('A file is required (field "file": PDF, PNG or JPEG)');

  const sniffed = sniffPdf(file.buffer) ?? sniffImage(file.buffer);
  if (!sniffed || !SAMPLE_MIMES.has(sniffed.mime)) {
    throw AppError.badRequest('That file is not a PDF, PNG or JPEG');
  }

  return toDto(await storeSample(clientId, kind, file.buffer, sniffed.mime, sniffed.ext, userId));
}

export async function remove(clientId: string, kind: OrderDocumentKind): Promise<void> {
  await requireClient(clientId);
  const existing = await repo.findOne(clientId, kind);
  await repo.remove(clientId, kind);
  if (existing?.samplePath) await storage.removeObjects([existing.samplePath]);
}

/* ------------------------------------------------ for orderDocs.service */

/** The template's boxes, or null when there is no template or its JSON is unreadable. */
export async function fieldsFor(
  clientId: string,
  kind: OrderDocumentKind,
): Promise<SignatureField[] | null> {
  const row = await repo.findOne(clientId, kind);
  if (!row) return null;
  return parseFields(row.fields);
}

export async function templateSummary(
  clientId: string,
  kind: OrderDocumentKind,
): Promise<{ fieldCount: number; legs: ('PICKUP' | 'DELIVERY')[]; updatedAt: string } | null> {
  const row = await repo.findOne(clientId, kind);
  if (!row) return null;
  const fields = parseFields(row.fields);
  if (!fields) return null;
  const legs = (['PICKUP', 'DELIVERY'] as const).filter((leg) =>
    fields.some((f) => f.leg === leg),
  );
  return { fieldCount: fields.length, legs, updatedAt: row.updatedAt.toISOString() };
}
