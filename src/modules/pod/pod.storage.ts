import { randomUUID } from 'node:crypto';
import type { PodLeg } from '@prisma/client';
import { POD_BUCKET, supabase } from '../../config/supabase.js';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/httpError.js';

/**
 * A NEW name on every call: pod/{folder}/{LEG}/photo-{random}.{ext}
 *
 * The folder is the consignment's id, or `batch-{batchId}` for the one photo and
 * signature many orders share. Always these two levels: the seed's clean-up walks them.
 *
 * A stop can have more than one proof: the current one, and those a correction
 * replaced. With one fixed name per stop the second capture would overwrite the
 * photo of the first, and the history would show the wrong picture.
 *
 * The cost is that an upload whose row was never written must be removed by the
 * caller, because no later attempt will land on the same name.
 */
export function objectPath(
  folder: string,
  leg: PodLeg,
  kind: 'photo' | 'signature',
  ext: string,
): string {
  return `${folder}/${leg}/${kind}-${randomUUID()}.${ext}`;
}

/**
 * A failure here is the storage's, never the file's: the bytes were checked before.
 * So it is a 503, which says "try again". On a 400 the phone gives up and deletes
 * the only copy of the proof.
 */
export async function uploadObject(
  path: string,
  body: Buffer,
  contentType: string,
): Promise<void> {
  const { error } = await supabase.storage.from(POD_BUCKET).upload(path, body, {
    contentType,
    // Names are unique, so a clash would be a bug; never write over evidence.
    upsert: false,
  });

  if (error) {
    throw new AppError(
      503,
      'STORAGE_UNAVAILABLE',
      `Could not store the proof file: ${error.message}`,
    );
  }
}

/** Best-effort cleanup after a failed write. Never throws — the caller is already failing. */
export async function removeObjects(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  try {
    await supabase.storage.from(POD_BUCKET).remove(paths);
  } catch (e) {
    console.error('Failed to clean up orphaned proof objects', paths, e);
  }
}

/**
 * The bytes themselves, for embedding in a generated PDF.
 *
 * `signedUrl` is the right answer for a browser; a server-side renderer needs the
 * file in hand. Returns null instead of throwing, the same way `signedUrl` does:
 * a POD report missing one photo is worth far more than no report at all.
 */
export async function downloadObject(path: string): Promise<Buffer | null> {
  const { data, error } = await supabase.storage.from(POD_BUCKET).download(path);

  if (error || !data) {
    console.error('Failed to download proof object', path, error);
    return null;
  }
  return Buffer.from(await data.arrayBuffer());
}

/** A time-limited link. The bucket is private, so this is the only way to view a file. */
export async function signedUrl(path: string): Promise<string | null> {
  const { data, error } = await supabase.storage
    .from(POD_BUCKET)
    .createSignedUrl(path, env.POD_SIGNED_URL_TTL);

  if (error || !data) {
    console.error('Failed to sign proof URL', path, error);
    return null;
  }
  return data.signedUrl;
}
