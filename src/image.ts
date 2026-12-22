export const MAX_BYTES = 40 * 1024 * 1024;
export const MAX_PIXELS = 50_000_000;
const MAX_SIDE = 16_384;

/** An error whose message is written for the person using the page. */
export class FriendlyError extends Error {}

export interface LoadedImage {
  file: Blob;
  url: string;
  name: string;
  width: number;
  height: number;
}

/** Looks at the file's contents, because names and MIME types can be wrong. */
async function isSupported(file: Blob): Promise<boolean> {
  const b = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const text = String.fromCharCode(...b);
  return (
    text.startsWith('\x89PNG\r\n\x1a\n') ||
    text.startsWith('\xff\xd8\xff') ||
    (text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP')
  );
}

export async function loadImage(file: File): Promise<LoadedImage> {
  if (file.size > MAX_BYTES) {
    const mb = Math.ceil(file.size / 1024 / 1024);
    throw new FriendlyError(`That file is ${mb} MB. Please use one under 40 MB.`);
  }
  if (!(await isSupported(file))) {
    throw new FriendlyError("That file type isn't supported. Please use a PNG, JPG or WebP image.");
  }

  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () =>
        reject(new FriendlyError("That image couldn't be opened. The file may be damaged."));
      img.src = url;
    });
    const { naturalWidth: width, naturalHeight: height } = img;
    if (width * height > MAX_PIXELS || Math.max(width, height) > MAX_SIDE) {
      throw new FriendlyError(
        `That image is ${width} × ${height} pixels, which is too large to process in a browser. Please use one under 50 megapixels.`,
      );
    }
    const name = file.name.replace(/\.[^.]+$/, '') || 'image';
    return { file, url, name, width, height };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

/** Draws the cutout over a colour or image at the cutout's full size. */
export async function compose(cutout: Blob, background: string | Blob): Promise<Blob> {
  const subject = await createImageBitmap(cutout);
  const { width, height } = subject;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('No canvas context');

  if (typeof background === 'string') {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);
  } else {
    // Matches the preview's "background-size: cover".
    const image = await createImageBitmap(background);
    const scale = Math.max(width / image.width, height / image.height);
    const w = image.width * scale;
    const h = image.height * scale;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, (width - w) / 2, (height - h) / 2, w, h);
    image.close();
  }
  ctx.drawImage(subject, 0, 0);
  subject.close();

  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Encoding failed'))), 'image/png'),
  );
}

/** Changes a picture's size smoothly. */
export async function resize(picture: Blob, width: number, height: number): Promise<Blob> {
  const image = await createImageBitmap(picture);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('No canvas context');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, width, height);
  image.close();
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Encoding failed'))), 'image/png'),
  );
}
