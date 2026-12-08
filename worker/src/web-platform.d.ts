// Shared render methods are compiled but never called by the room. Describe only
// their canvas surface here. Browser globals from lib.dom are deliberately absent.
interface ImportMeta {
  readonly env?: { readonly DEV: boolean };
}

interface CanvasRenderingContext2D {
  fillStyle: string;
  strokeStyle: string;
  font: string;
  textAlign: "center" | "start" | "end" | "left" | "right";
  globalAlpha: number;
  imageSmoothingEnabled: boolean;
  lineWidth: number;
  lineCap: "butt" | "round" | "square";
  lineJoin: "bevel" | "round" | "miter";
  save(): void;
  restore(): void;
  beginPath(): void;
  closePath(): void;
  fill(): void;
  stroke(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  rotate(angle: number): void;
  translate(x: number, y: number): void;
  arc(x: number, y: number, radius: number, start: number, end: number): void;
  fillRect(x: number, y: number, width: number, height: number): void;
  strokeRect(x: number, y: number, width: number, height: number): void;
  fillText(text: string, x: number, y: number): void;
  drawImage(image: CanvasImageSource, x: number, y: number): void;
}

type OffscreenCanvasRenderingContext2D = CanvasRenderingContext2D;
interface CanvasRenderingContext2DSettings { alpha?: boolean }
interface HTMLCanvasElement {
  width: number;
  height: number;
  getContext(kind: "2d", settings: CanvasRenderingContext2DSettings): CanvasRenderingContext2D | null;
}
type OffscreenCanvas = HTMLCanvasElement;
type CanvasImageSource = HTMLCanvasElement | OffscreenCanvas;
