/** References only: the host resolves bytes within the owning session. */
export interface UserImage {
  readonly id: string;
  readonly name: string;
  readonly mimeType: "image/jpeg" | "image/png";
}

export interface ImageUpload {
  readonly id: string;
  readonly name: string;
  readonly dataUrl: string;
}

export const IMAGE_LIMITS = Object.freeze({
  perMessage: 3,
  perContext: 6,
  bytes: 1536 * 1024,
  dimension: 4096,
  pixels: 16_000_000,
  estimatedTokens: 4096,
});

export type ImageResolver = (image: UserImage, signal?: AbortSignal) => Promise<string>;
