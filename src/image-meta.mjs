import fs from 'node:fs';

export function readImageDimensions(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(65536);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    if (bytesRead < 12) return null;

    // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offset 16..23
    if (
      bytesRead >= 24 &&
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    ) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), format: 'png' };
    }

    // GIF: GIF87a / GIF89a
    if (bytesRead >= 10 && buf.toString('ascii', 0, 3) === 'GIF') {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), format: 'gif' };
    }

    // WebP: RIFF....WEBP
    if (
      bytesRead >= 30 &&
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP'
    ) {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8X' && bytesRead >= 30) {
        const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return { width: w, height: h, format: 'webp' };
      }
      if (chunk === 'VP8 ' && bytesRead >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff, format: 'webp' };
      }
      if (chunk === 'VP8L' && bytesRead >= 25) {
        const b = buf.readUInt32LE(21);
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1, format: 'webp' };
      }
    }

    // JPEG: FF D8
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < bytesRead) {
        if (buf[i] !== 0xff) { i += 1; continue; }
        while (i < bytesRead && buf[i] === 0xff) i += 1;
        if (i >= bytesRead) break;
        const marker = buf[i++];
        if (marker === 0xd9 || marker === 0xda) break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (i + 2 > bytesRead) break;
        const len = buf.readUInt16BE(i);
        if (len < 2 || i + len > bytesRead) break;
        if (
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf)
        ) {
          return { width: buf.readUInt16BE(i + 5), height: buf.readUInt16BE(i + 3), format: 'jpeg' };
        }
        i += len;
      }
    }
  } catch {
    return null;
  }
  return null;
}
