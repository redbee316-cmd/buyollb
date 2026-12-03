const ALLOWED_MIME = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];

export async function resizeAndCompressGiftImage(
  file: File,
  maxDim = 320,
  maxBytes = 2 * 1024 * 1024
): Promise<{ dataUrl: string }> {
  if (!ALLOWED_MIME.includes(file.type.toLowerCase())) {
    throw new Error('Gift image must be JPG, PNG, or WebP.');
  }

  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Could not read selected image file.'));
    };
    reader.onerror = () => reject(new Error('Failed to read image file.'));
    reader.readAsDataURL(file);
  });

  // Resize & compress on an offscreen canvas so gift thumbnails stay light and <= 2MB
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Invalid image file.'));
    el.src = rawDataUrl;
  });

  const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
  const targetW = Math.max(1, Math.round((img.width || maxDim) * scale));
  const targetH = Math.max(1, Math.round((img.height || maxDim) * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    if (file.size <= maxBytes) return { dataUrl: rawDataUrl };
    throw new Error('Browser canvas unavailable and image exceeds 2 MB.');
  }

  ctx.clearRect(0, 0, targetW, targetH);
  ctx.drawImage(img, 0, 0, targetW, targetH);

  const preferredType =
    file.type === 'image/png' ? 'image/png' : file.type === 'image/webp' ? 'image/webp' : 'image/jpeg';

  let out = canvas.toDataURL(preferredType, 0.85);
  if (preferredType === 'image/png' && out.length * 0.75 > maxBytes) {
    out = canvas.toDataURL('image/jpeg', 0.82);
  }
  if (out.length * 0.75 > maxBytes) {
    out = canvas.toDataURL('image/jpeg', 0.65);
  }
  if (out.length * 0.75 > maxBytes) {
    throw new Error('Compressed gift image still exceeds 2 MB. Choose a smaller image.');
  }

  return { dataUrl: out };
}
