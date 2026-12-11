// A small .xlsx reader for the tests (Node built-ins only): it checks the zip structure and every
// entry's CRC-32, and reads sheet names, cell types, styles and values back.

import zlib from 'node:zlib';

/** name -> Buffer for every entry, after checking the zip's central directory and CRCs. */
export function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('no end-of-central-directory record');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  let p = buf.readUInt32LE(eocd + 16);
  if (p + cdSize !== eocd) throw new Error('central directory size/offset mismatch');
  const out = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`bad central header ${n}`);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error(`bad local header for ${name}`);
    if (buf.toString('utf8', local + 30, local + 30 + buf.readUInt16LE(local + 26)) !== name) throw new Error(`local name mismatch for ${name}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + compSize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : method === 0 ? raw : null;
    if (!data) throw new Error(`unknown method ${method} for ${name}`);
    if (data.length !== size) throw new Error(`size mismatch for ${name}`);
    if (zlib.crc32(data) !== crc) throw new Error(`CRC mismatch for ${name}`);
    out.set(name, data);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const unxml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** { names, sheets: { name: rows of [{ type: 'n'|'s', value, style }] }, files } */
export function readXlsx(buf) {
  const files = unzip(buf);
  const text = (n) => {
    const b = files.get(n);
    if (!b) throw new Error(`missing ${n}`);
    return b.toString('utf8');
  };
  const wb = text('xl/workbook.xml');
  const rels = new Map([...text('xl/_rels/workbook.xml.rels').matchAll(/<Relationship [^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g)].map((m) => [m[1], m[2]]));
  const names = [];
  const sheets = {};
  for (const m of wb.matchAll(/<sheet name="([^"]*)" sheetId="\d+" r:id="([^"]+)"\/>/g)) {
    const name = unxml(m[1]);
    names.push(name);
    const xml = text(`xl/${rels.get(m[2])}`);
    sheets[name] = [...xml.matchAll(/<row [^>]*>(.*?)<\/row>/gs)].map((row) =>
      [...row[1].matchAll(/<c r="[A-Z]+\d+"(?: s="(\d+)")?(?: t="(\w+)")?>(.*?)<\/c>/gs)].map((c) => {
        if (c[2] === 'inlineStr') return { type: 's', value: unxml(/<t[^>]*>(.*?)<\/t>/s.exec(c[3])?.[1] ?? ''), style: Number(c[1] ?? 0) };
        if (/<f>/.test(c[3])) return { type: 'f', value: c[3], style: Number(c[1] ?? 0) };
        return { type: 'n', value: Number(/<v>(.*?)<\/v>/.exec(c[3])[1]), style: Number(c[1] ?? 0) };
      }),
    );
  }
  return { names, sheets, files, styles: text('xl/styles.xml'), contentTypes: text('[Content_Types].xml') };
}
