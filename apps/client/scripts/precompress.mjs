/**
 * Precompress text assets in dist/ with Brotli and gzip so the server can
 * serve them via @fastify/static's `preCompressed` option instead of
 * spending CPU compressing on every request (or serving uncompressed).
 */
import { promises as fs } from "node:fs";
import { join, extname } from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

const DIST = join(fileURLToPath(new URL(".", import.meta.url)), "..", "dist");
const COMPRESSIBLE = new Set([
  ".js", ".mjs", ".css", ".html", ".json", ".svg", ".txt", ".map", ".xml", ".webmanifest",
]);
const MIN_SIZE = 1024;

async function* walk(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else yield path;
  }
}

let count = 0;
let inputBytes = 0;
let brBytes = 0;
const tasks = [];
for await (const file of walk(DIST)) {
  if (!COMPRESSIBLE.has(extname(file))) continue;
  tasks.push(
    (async () => {
      const data = await fs.readFile(file);
      if (data.length < MIN_SIZE) return;
      const [br, gz] = await Promise.all([
        brotli(data, {
          params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
            [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length,
          },
        }),
        gzip(data, { level: 9 }),
      ]);
      // Only keep variants that actually save bytes.
      const writes = [];
      if (br.length < data.length) writes.push(fs.writeFile(file + ".br", br));
      if (gz.length < data.length) writes.push(fs.writeFile(file + ".gz", gz));
      await Promise.all(writes);
      count += 1;
      inputBytes += data.length;
      brBytes += br.length;
    })(),
  );
}
await Promise.all(tasks);
console.log(
  `precompressed ${count} files: ${(inputBytes / 1024 / 1024).toFixed(1)}MB -> ${(brBytes / 1024 / 1024).toFixed(1)}MB brotli`,
);
