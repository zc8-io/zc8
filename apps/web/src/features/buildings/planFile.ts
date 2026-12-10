// Turn an uploaded drawing into what the API stores (apps/api routes/buildings.ts): an image the
// browser shows (PNG/JPEG/WebP/SVG) and its pixel size; a PDF is rendered here, page by page on
// demand, to a PNG (long side ~4000 px -- sharp enough to zoom into a room), and the PDF is kept
// as the original for download. Rendering in the browser keeps PDF parsing off the server.
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/svg+xml"];
const TARGET = 4000;

export type PreparedPlan = {
  image: Blob;
  type: string;
  width: number;
  height: number;
  source?: File;
  pages?: number;
};

async function imageSize(blob: Blob): Promise<{ width: number; height: number }> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    // An SVG without width/height reports 0 or 150x150 -- fall back to its viewBox.
    if (blob.type === "image/svg+xml") {
      const vb = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(await blob.text());
      if (vb)
        return {
          width: Math.round(Number(vb[1])),
          height: Math.round(Number(vb[2])),
        };
    }
    return { width: img.naturalWidth, height: img.naturalHeight };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function pdfPages(file: File): Promise<number> {
  const pdf = await loadPdf(file);
  return pdf.numPages;
}

async function loadPdf(file: File) {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
  return pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
}

export async function preparePlan(file: File, page = 1): Promise<PreparedPlan> {
  if (IMAGE_TYPES.includes(file.type)) return { image: file, type: file.type, ...(await imageSize(file)) };
  if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) throw new Error("PDF, PNG, JPEG, WebP or SVG");
  const pdf = await loadPdf(file);
  const p = await pdf.getPage(Math.min(Math.max(page, 1), pdf.numPages));
  const base = p.getViewport({ scale: 1 });
  const scale = Math.min(6, TARGET / Math.max(base.width, base.height));
  const vp = p.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await p.render({ canvas, canvasContext: ctx, viewport: vp }).promise;
  const image = await new Promise<Blob>((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error("render failed"))), "image/png"));
  return {
    image,
    type: "image/png",
    width: canvas.width,
    height: canvas.height,
    source: file,
    pages: pdf.numPages,
  };
}
