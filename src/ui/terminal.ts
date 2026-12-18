import { styleText } from "node:util";

type Style = Parameters<typeof styleText>[0];

export const paint = (style: Style, text: string): string => styleText(style, text, { stream: process.stdout });

export const c = {
  dim: (t: string) => paint("dim", t),
  bold: (t: string) => paint("bold", t),
  cyan: (t: string) => paint("cyan", t),
  green: (t: string) => paint("green", t),
  yellow: (t: string) => paint("yellow", t),
  red: (t: string) => paint("red", t),
  magenta: (t: string) => paint("magenta", t),
  blue: (t: string) => paint("blue", t),
};

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Spinner simples de uma linha; some antes do primeiro token do stream. */
export class Spinner {
  private timer?: NodeJS.Timeout;
  private frame = 0;
  private text = "";

  start(text: string): void {
    this.text = text;
    if (!process.stdout.isTTY) return;
    if (this.timer) return;
    this.timer = setInterval(() => {
      const f = FRAMES[this.frame++ % FRAMES.length];
      process.stdout.write(`\r\x1b[2K${c.cyan(f ?? "")} ${c.dim(this.text)}`);
    }, 80);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
    process.stdout.write("\r\x1b[2K");
  }
}

export function formatMs(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}
