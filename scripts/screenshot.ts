/**
 * Renders the dashboard with a handful of scripted runs and saves docs/dashboard.png.
 * Uses a throwaway database, so it never touches data/clerk.db.
 *
 *   npm run screenshot
 *   CHROMIUM_PATH=/path/to/chrome npm run screenshot
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { buildServer } from "../src/api/server.js";
import { createClerk } from "../src/clerk.js";
import { loadConfig } from "../src/config.js";

const ROOT = new URL("../", import.meta.url);
const OUTPUT = new URL("docs/dashboard.png", ROOT);

// Submitted oldest first; the list shows newest first.
const SAMPLES = [
  "samples/ticket-01-2fa.txt",
  "samples/invoice-01.txt",
  "samples/ticket-03-ar-login.txt",
  "samples/invoice-05-duplicate.txt",
  "samples/invoice-04-ar.txt",
  "samples/ticket-05-outage.txt",
  "samples/invoice-07-vat-mismatch.txt",
  "samples/invoice-02.txt",
];

const dir = mkdtempSync(join(tmpdir(), "clerk-screenshot-"));
const clerk = createClerk(
  loadConfig({
    CLERK_PROVIDER: "scripted",
    CLERK_DB_PATH: join(dir, "clerk.db"),
    LOG_LEVEL: "warn",
  }),
);
const { app, runner } = buildServer(clerk);

try {
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const ids: string[] = [];
  for (const file of SAMPLES) {
    const res = await fetch(`${base}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: readFileSync(new URL(file, ROOT), "utf8"), source_name: file }),
    });
    const { run } = (await res.json()) as { run: { id: string } };
    await runner.settled(run.id);
    ids.push(run.id);
  }

  // Approve the Arabic invoice so the list shows a run that finished after review.
  const arabic = ids[SAMPLES.indexOf("samples/invoice-04-ar.txt")] ?? "";
  await fetch(`${base}/runs/${arabic}/approve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reviewer: "maha.alharbi", note: "Annual contract, budget confirmed." }),
  });
  await runner.settled(arabic);

  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH ?? "/opt/pw-browsers/chromium",
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1360, height: 980 },
      deviceScaleFactor: 2,
      colorScheme: "light",
    });
    const paused = ids.at(-1) ?? "";
    await page.goto(`${base}/#${paused}`);
    await page.locator(".timeline").waitFor();
    await page.screenshot({ path: OUTPUT.pathname, fullPage: false });
    console.log(`wrote ${OUTPUT.pathname}`);
  } finally {
    await browser.close();
  }
} finally {
  await app.close();
  await runner.drain(5_000);
  clerk.close();
  rmSync(dir, { recursive: true, force: true });
}
