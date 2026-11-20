import zlib from "node:zlib";

/**
 * The text files inside a ZIP archive (e.g. a CI artifact), read in memory – no tool, no temp folder. Only stored and
 * deflated entries (what GitHub and every common zipper write); a name filter and a size cap per entry. Never throws:
 * a broken archive gives what could be read.
 */
export function readZipTexts(buf: Buffer, nameFilter: RegExp = /./, maxBytes = 400_000): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = [];
  // the end-of-central-directory record: the last 22..65557 bytes
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return out;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/") || !nameFilter.test(name) || usize > maxBytes) continue;
    try {
      if (buf.readUInt32LE(local) !== 0x04034b50) continue;
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + csize);
      const raw = method === 0 ? data : method === 8 ? zlib.inflateRawSync(data) : undefined;
      if (raw) out.push({ name, text: raw.toString("utf8") });
    } catch { /* skip this entry */ }
  }
  return out;
}
