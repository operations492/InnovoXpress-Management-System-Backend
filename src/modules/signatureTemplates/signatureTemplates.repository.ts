import type { OrderDocumentKind, Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';

/** All Prisma access for per-client signature templates. */

export async function clientExists(clientId: string): Promise<boolean> {
  const row = await prisma.client.findUnique({ where: { id: clientId }, select: { id: true } });
  return row !== null;
}

export function listForClient(clientId: string) {
  return prisma.clientSignatureTemplate.findMany({
    where: { clientId },
    orderBy: { kind: 'asc' },
  });
}

export function findOne(clientId: string, kind: OrderDocumentKind) {
  return prisma.clientSignatureTemplate.findUnique({
    where: { clientId_kind: { clientId, kind } },
  });
}

export function upsert(
  clientId: string,
  kind: OrderDocumentKind,
  data: {
    fields?: Prisma.InputJsonValue;
    samplePath?: string | null;
    sampleMime?: string | null;
    updatedByUserId: string | null;
  },
) {
  return prisma.clientSignatureTemplate.upsert({
    where: { clientId_kind: { clientId, kind } },
    create: { clientId, kind, fields: data.fields ?? [], ...withoutFields(data) },
    update: data,
  });
}

function withoutFields<T extends { fields?: unknown }>(data: T): Omit<T, 'fields'> {
  const { fields: _fields, ...rest } = data;
  return rest;
}

export function remove(clientId: string, kind: OrderDocumentKind) {
  return prisma.clientSignatureTemplate.deleteMany({ where: { clientId, kind } });
}

/** The order document a sample is copied from, with the client it belongs to. */
export function findOrderDocument(id: string) {
  return prisma.orderDocument.findUnique({
    where: { id },
    select: { id: true, kind: true, path: true, mime: true, consignment: { select: { clientId: true } } },
  });
}
