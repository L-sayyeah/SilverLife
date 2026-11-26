import { randomUUID } from "node:crypto";
import type { ImageUpload } from "../../src/agent/images.ts";

/** Synthetic 1×1 PNG, no personal information. */
export const imageDataUrl =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
export const imageUpload = (): ImageUpload => ({
  id: randomUUID(),
  name: "synthetic.png",
  dataUrl: imageDataUrl,
});
