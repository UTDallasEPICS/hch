import { createError } from 'h3'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

// Optional proof file on a medication history entry (#225), e.g. a
// prescription or a photo of a pharmacy label. Stored on local disk like the
// physician statement uploads; encrypted storage is REQ-F-10.

export const MAX_PROOF_SIZE_BYTES = 10 * 1024 * 1024
export const PROOF_NAME_MAX_LENGTH = 200

const PROOF_DIR = join(process.cwd(), 'server', 'uploads', 'medication-proofs')

type ProofKind = { ext: '.pdf' | '.png' | '.jpg'; mimeType: string }

const KINDS: Record<ProofKind['ext'], ProofKind> = {
  '.pdf': { ext: '.pdf', mimeType: 'application/pdf' },
  '.png': { ext: '.png', mimeType: 'image/png' },
  '.jpg': { ext: '.jpg', mimeType: 'image/jpeg' },
}

function startsWith(bytes: Uint8Array, signature: number[]) {
  return bytes.length >= signature.length && signature.every((b, i) => bytes[i] === b)
}

/**
 * Detects the file type from its first bytes. The browser's content type and
 * the file name are not trusted. Returns null for anything we don't accept.
 */
export function detectProofKind(bytes: Uint8Array): ProofKind | null {
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return KINDS['.pdf'] // %PDF-
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return KINDS['.png']
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return KINDS['.jpg']
  return null
}

type MultipartPart = { name?: string; filename?: string; data: Buffer }

export type ProofUpload = { data: Buffer; originalName: string; kind: ProofKind }

/** Validates the `file` part of a multipart upload. Throws 400 with a readable message. */
export function parseProofUpload(parts: MultipartPart[] | undefined): ProofUpload {
  const filePart = parts?.find((part) => part.name === 'file')
  if (!filePart?.data?.length || !filePart.filename) {
    throw createError({ statusCode: 400, statusMessage: 'No file uploaded' })
  }
  if (filePart.data.length > MAX_PROOF_SIZE_BYTES) {
    throw createError({ statusCode: 400, statusMessage: 'File must be 10 MB or smaller' })
  }
  const kind = detectProofKind(filePart.data)
  if (!kind) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Only PDF, JPEG, or PNG files are allowed',
    })
  }
  return { data: filePart.data, originalName: cleanOriginalName(filePart.filename), kind }
}

/** Keeps the original name for display only: no path parts, no control characters. */
export function cleanOriginalName(raw: string): string {
  const name = basename(raw.replace(/\\/g, '/'))
    .replace(/[\u0000-\u001f\u007f"]/g, '')
    .trim()
  return (name || 'proof').slice(0, PROOF_NAME_MAX_LENGTH)
}

// Stored names are always `<uuid><ext>`. Anything else in the database is
// refused rather than joined into a path.
const STORED_NAME = /^[0-9a-f-]{36}\.(pdf|png|jpg)$/

function storedPath(storedName: string) {
  if (!STORED_NAME.test(storedName)) {
    throw createError({ statusCode: 500, statusMessage: 'Invalid stored file name' })
  }
  return join(PROOF_DIR, storedName)
}

/** Writes the file under a random name and returns that name (saved as proofPath). */
export async function saveProofFile(upload: ProofUpload): Promise<string> {
  await mkdir(PROOF_DIR, { recursive: true })
  const storedName = `${randomUUID()}${upload.kind.ext}`
  await writeFile(storedPath(storedName), upload.data)
  return storedName
}

/** Returns the file bytes and content type, or null when the file is gone. */
export async function readProofFile(
  storedName: string
): Promise<{ data: Buffer; mimeType: string } | null> {
  const path = storedPath(storedName)
  try {
    const data = await readFile(path)
    const ext = path.slice(path.lastIndexOf('.')) as ProofKind['ext']
    return { data, mimeType: KINDS[ext].mimeType }
  } catch {
    return null
  }
}

/** Best effort: a missing file is fine, the database row is what matters. */
export async function removeProofFile(storedName: string | null | undefined): Promise<void> {
  if (!storedName) return
  try {
    await unlink(storedPath(storedName))
  } catch {
    // Already gone, or the stored name was invalid. Nothing else to do.
  }
}

/** Content-Disposition value that is safe for any original file name. */
export function attachmentHeader(originalName: string): string {
  const ascii = originalName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(originalName)}`
}
