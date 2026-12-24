import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const SIZES = { large: 2000, small: 700 };
const FORMATS = new Set(['jpeg', 'png', 'webp', 'heif', 'tiff', 'gif']);

export function photoStore(dir) {
  const file = (key, size) => path.join(dir, `${key}-${size}.webp`);

  async function remove(key) {
    await Promise.all(Object.keys(SIZES).map((size) => fs.rm(file(key, size), { force: true })));
  }

  return {
    dir,
    prepare: () => fs.mkdir(dir, { recursive: true }),
    remove,

    /**
     * Saves a large and a small WebP copy of an uploaded image. Re-encoding also
     * drops the metadata, so a phone photo's GPS position is never published.
     */
    async save(source) {
      const { format } = await sharp(source).metadata();
      if (!FORMATS.has(format)) throw new Error(`Unsupported image format: ${format}`);
      const key = randomUUID();
      try {
        let large;
        for (const [size, px] of Object.entries(SIZES)) {
          const info = await sharp(source)
            .rotate() // apply the camera's orientation before the metadata is dropped
            .resize(px, px, { fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 84 })
            .toFile(file(key, size));
          if (size === 'large') large = info;
        }
        return { key, width: large.width, height: large.height };
      } catch (err) {
        await remove(key);
        throw err;
      }
    },
  };
}
