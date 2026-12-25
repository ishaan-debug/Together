// Copies MediaPipe's selfie segmentation (its script, WebAssembly and model) into public/mediapipe, so
// background blur loads it from this site rather than a third-party CDN. Runs before `dev` and `build`.
import { cpSync, mkdirSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const from = dirname(require.resolve("@mediapipe/selfie_segmentation/package.json"));
const to = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "mediapipe");

mkdirSync(to, { recursive: true });
const files = readdirSync(from).filter((f) => /\.(js|wasm|tflite|binarypb|data)$/.test(f));
for (const file of files) cpSync(join(from, file), join(to, file));
console.log(`MediaPipe: copied ${files.length} files to public/mediapipe`);
