import { BadRequestException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export const hotspotGalleryUploadLimit = 8 * 1024 * 1024;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpegSignature = Buffer.from([0xff, 0xd8, 0xff]);

function readAttribution(raw: unknown) {
  let parsed: unknown;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : null;
  } catch {
    throw new BadRequestException('Invalid photo attribution');
  }
  if (!parsed || typeof parsed !== 'object') throw new BadRequestException('Photo attribution is required');
  const { title, photographer, sourceUrl, license, licenseUrl } = parsed as Record<string, unknown>;
  if (typeof title !== 'string' || !title.trim() || title.length > 300 ||
      typeof photographer !== 'string' || !photographer.trim() || photographer.length > 300 ||
      typeof license !== 'string' || !license.trim() || license.length > 100 ||
      typeof sourceUrl !== 'string' || !/^https:\/\/commons\.wikimedia\.org\/\?curid=[1-9]\d{0,15}$/.test(sourceUrl) ||
      typeof licenseUrl !== 'string' ||
      !/^https:\/\/creativecommons\.org\/(?:licenses\/(?:by|by-sa)\/[234]\.\d|publicdomain\/(?:zero|mark)\/1\.0)\/?$/i.test(licenseUrl)) {
    throw new BadRequestException('Photo attribution must include a title, photographer, Commons source, and supported license');
  }
  return { title: title.trim(), photographer: photographer.trim(), sourceUrl, license: license.trim(), licenseUrl };
}

export async function storeCreditedHotspotPhoto<Row>(
  directory: string,
  photo: Pick<Express.Multer.File, 'buffer' | 'mimetype'> | undefined,
  attribution: unknown,
  createGalleryRow: (filename: string) => Promise<Row>,
) {
  const credit = readAttribution(attribution);
  if (!photo?.buffer?.length || photo.buffer.length > hotspotGalleryUploadLimit) {
    throw new BadRequestException('A photo smaller than 8 MB is required');
  }
  const jpeg = photo.mimetype === 'image/jpeg' && photo.buffer.subarray(0, jpegSignature.length).equals(jpegSignature);
  const png = photo.mimetype === 'image/png' && photo.buffer.subarray(0, pngSignature.length).equals(pngSignature);
  if (!jpeg && !png) throw new BadRequestException('Gallery photo must be a JPEG or PNG');

  await mkdir(directory, { recursive: true });
  const filename = `credited-${randomBytes(16).toString('hex')}.${png ? 'png' : 'jpg'}`;
  const createdFiles: string[] = [];
  try {
    for (const [name, contents] of [
      [filename + '.attribution.json', JSON.stringify(credit)],
      [filename, photo.buffer],
    ] as const) {
      const filePath = join(directory, name);
      const handle = await open(filePath, 'wx', 0o644);
      createdFiles.push(filePath);
      try {
        await handle.writeFile(contents);
      } finally {
        await handle.close();
      }
    }
    const row = await createGalleryRow(filename);
    return { filename, row };
  } catch (error) {
    await Promise.allSettled(createdFiles.map(filePath => unlink(filePath)));
    throw error;
  }
}
