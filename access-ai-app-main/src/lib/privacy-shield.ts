// Local Privacy Shield: on-device face blur + PII redaction.
// Uses the browser's native Shape Detection API where available
// (FaceDetector/TextDetector). Text/audio PII redaction uses regex
// and works in every browser. Nothing leaves the device.

export const PII_PATTERNS: Record<string, RegExp> = {
  email: /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/gi,
  phone:
    /\b(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}\b/g,
  ssn: /\b\d{3}-\d{2}-\d{4}\b/g,
  creditCard: /\b(?:\d[ -]?){13,19}\b/g,
  ipv4: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
  address:
    /\b\d{1,6}\s+[A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)*\s+(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Ln|Lane|Dr|Drive|Way|Ct|Court|Pl|Place|Hwy|Highway)\b\.?/g,
  zip: /\b\d{5}(?:-\d{4})?\b/g,
};

export type RedactionCounts = Partial<Record<keyof typeof PII_PATTERNS, number>>;

export function redactText(input: string): {
  text: string;
  counts: RedactionCounts;
  total: number;
} {
  let out = input;
  const counts: RedactionCounts = {};
  let total = 0;
  for (const key of Object.keys(PII_PATTERNS) as (keyof typeof PII_PATTERNS)[]) {
    let n = 0;
    out = out.replace(PII_PATTERNS[key], () => {
      n++;
      return `[${String(key).toUpperCase()} REDACTED]`;
    });
    if (n) {
      counts[key] = n;
      total += n;
    }
  }
  return { text: out, counts, total };
}

type DetectedBox = { x: number; y: number; width: number; height: number };
type Detector = { detect: (src: CanvasImageSource) => Promise<{ boundingBox: DetectedBox }[]> };

export type ShieldDetectors = {
  face: Detector | null;
  text: Detector | null;
  supported: { face: boolean; text: boolean };
};

export function createShieldDetectors(): ShieldDetectors {
  if (typeof window === "undefined") {
    return { face: null, text: null, supported: { face: false, text: false } };
  }
  const w = window as unknown as {
    FaceDetector?: new (o?: { fastMode?: boolean; maxDetectedFaces?: number }) => Detector;
    TextDetector?: new () => Detector;
  };
  let face: Detector | null = null;
  let text: Detector | null = null;
  try {
    if (w.FaceDetector) face = new w.FaceDetector({ fastMode: true, maxDetectedFaces: 10 });
  } catch {
    face = null;
  }
  try {
    if (w.TextDetector) text = new w.TextDetector();
  } catch {
    text = null;
  }
  return { face, text, supported: { face: !!face, text: !!text } };
}

export async function blurSensitiveRegions(
  canvas: HTMLCanvasElement,
  detectors: ShieldDetectors,
): Promise<{ faces: number; texts: number }> {
  const ctx = canvas.getContext("2d");
  if (!ctx) return { faces: 0, texts: 0 };
  const W = canvas.width;
  const H = canvas.height;

  const jobs: Promise<{ kind: "face" | "text"; box: DetectedBox }[]>[] = [];
  if (detectors.face) {
    jobs.push(
      detectors.face
        .detect(canvas)
        .then((rs) => rs.map((r) => ({ kind: "face" as const, box: r.boundingBox })))
        .catch(() => []),
    );
  }
  if (detectors.text) {
    jobs.push(
      detectors.text
        .detect(canvas)
        .then((rs) => rs.map((r) => ({ kind: "text" as const, box: r.boundingBox })))
        .catch(() => []),
    );
  }
  const detections = (await Promise.all(jobs)).flat();

  let faces = 0;
  let texts = 0;
  for (const { kind, box } of detections) {
    const x = Math.max(0, Math.floor(box.x));
    const y = Math.max(0, Math.floor(box.y));
    const w = Math.min(Math.ceil(box.width), W - x);
    const h = Math.min(Math.ceil(box.height), H - y);
    if (w <= 1 || h <= 1) continue;

    // Pixelate: downscale then upscale with nearest-neighbor.
    const tmp = document.createElement("canvas");
    const scale = kind === "face" ? 0.06 : 0.1;
    tmp.width = Math.max(1, Math.round(w * scale));
    tmp.height = Math.max(1, Math.round(h * scale));
    const tctx = tmp.getContext("2d");
    if (!tctx) continue;
    tctx.imageSmoothingEnabled = false;
    tctx.drawImage(canvas, x, y, w, h, 0, 0, tmp.width, tmp.height);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tmp, 0, 0, tmp.width, tmp.height, x, y, w, h);
    ctx.imageSmoothingEnabled = true;

    // Outline to make the redaction visible.
    ctx.strokeStyle =
      kind === "face" ? "rgba(34,197,94,0.95)" : "rgba(234,179,8,0.95)";
    ctx.lineWidth = 2;
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);

    if (kind === "face") faces++;
    else texts++;
  }
  return { faces, texts };
}
