// Membuat resources/icon.png (1024x1024) dari resources/icon.svg memakai sharp.
// Dipakai di CI sebelum `capacitor-assets generate`.
import { readFileSync, writeFileSync } from 'node:fs';
import sharp from 'sharp';

const svg = readFileSync(new URL('../resources/icon.svg', import.meta.url));
const png = await sharp(svg, { density: 384 })
  .resize(1024, 1024, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
  .png()
  .toBuffer();
writeFileSync(new URL('../resources/icon.png', import.meta.url), png);
console.log('resources/icon.png dibuat:', png.length, 'byte');
