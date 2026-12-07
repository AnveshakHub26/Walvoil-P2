/**
 * Compresses/resizes oversized scanned images in the browser so uploads
 * always fit comfortably under Vercel Serverless's 4.5 MB payload cap
 * while keeping handwriting sharp for layout detection and Gemini Vision.
 */
export async function compressImageForUpload(
  file: File,
  maxBytes: number = 2.5 * 1024 * 1024,
  maxDimension: number = 2200
): Promise<File> {
  if (file.size <= maxBytes) {
    return file;
  }

  let objectUrl: string | null = null;
  try {
    const img = new Image();
    objectUrl = URL.createObjectURL(file);
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Failed to decode image for compression'));
      img.src = objectUrl!;
    });

    const scale = Math.min(1, maxDimension / Math.max(img.naturalWidth, img.naturalHeight));
    const targetW = Math.max(1, Math.round(img.naturalWidth * scale));
    const targetH = Math.max(1, Math.round(img.naturalHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;

    const ctx = canvas.getContext('2d');
    if (!ctx) return file;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const qualities = [0.88, 0.78, 0.68, 0.56];
    let bestBlob: Blob | null = null;
    for (const q of qualities) {
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', q)
      );
      if (blob) {
        bestBlob = blob;
        if (blob.size <= maxBytes) break;
      }
    }

    canvas.width = 0;
    canvas.height = 0;

    if (bestBlob && bestBlob.size < file.size) {
      const baseName = file.name.replace(/\.[^/.]+$/, '').trim() || 'report_scan';
      return new File([bestBlob], `${baseName}.jpg`, {
        type: 'image/jpeg',
        lastModified: file.lastModified,
      });
    }
  } catch {
    // Fall back to original file if browser canvas decoding fails
  } finally {
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
  }

  return file;
}
