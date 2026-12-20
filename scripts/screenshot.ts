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

// Submitted oldest first; the list shows newest first. Decisions are made through the API
// the same way a reviewer would, so the list ends up with every kind of outcome. The last
// one is submitted by maha.alharbi and shown to omar.khalil, signed in, who can decide it.
const SAMPLES = [
  "samples/other-01-newsletter.txt",
  "samples/ticket-04-ar-vat-number.txt",
  "samples/invoice-03.txt",
  "samples/ticket-02-refund.txt",
  "samples/invoice-07-vat-mismatch.txt",
  "samples/ticket-03-ar-login.txt",
  "samples/invoice-08-uk-legal.txt",
  "samples/invoice-01.txt",
  "samples/invoice-05-duplicate.txt",
  "samples/invoice-09-credit-note.txt",
  "samples/invoice-04-ar.txt",
  "samples/ticket-07-phishing.txt",
  "samples/invoice-11-retainer-paid.txt",
  "samples/ticket-05-outage.txt",
  "samples/invoice-02.txt",
];
const SUBMITTER: Record<string, string> = { "samples/invoice-02.txt": "maha.alharbi" };
const VIEWER = "omar.khalil";

const DECISIONS: Record<
  string,
  { path: "approve" | "reject"; reviewer: string; body: Record<string, string> }
> = {
  "samples/invoice-04-ar.txt": {
    path: "approve",
    reviewer: "maha.alharbi",
    body: { note: "Q4 hosting matches the signed MSA; budget line 4120." },
  },
  "samples/invoice-08-uk-legal.txt": {
    path: "reject",
    reviewer: "omar.khalil",
    body: { reason: "Engagement letter capped fees at GBP 9,500; asking the firm to reissue." },
  },
};

const dir = mkdtempSync(join(tmpdir(), "clerk-screenshot-"));
const clerk = createClerk(
  loadConfig({
    CLERK_PROVIDER: "scripted",
    CLERK_DB_PATH: join(dir, "clerk.db"),
    LOG_LEVEL: "warn",
  }),
);
const { app, runner } = buildServer(clerk);
const tokens = Object.fromEntries(
  ["maha.alharbi", "omar.khalil"].map((name) => [
    name,
    clerk.reviewers.create(name, "reviewer").token,
  ]),
);

async function post(url: string, body: unknown, token?: string): Promise<{ run: { id: string } }> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${url}: ${String(res.status)} ${await res.text()}`);
  return (await res.json()) as { run: { id: string } };
}

try {
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  let last = "";
  for (const file of SAMPLES) {
    const text = readFileSync(new URL(file, ROOT), "utf8");
    const submitter = SUBMITTER[file];
    const { run } = await post(
      `${base}/runs`,
      { text, source_name: file.replace("samples/", "") },
      submitter ? tokens[submitter] : undefined,
    );
    await runner.settled(run.id);
    const decision = DECISIONS[file];
    if (decision) {
      await post(
        `${base}/runs/${run.id}/${decision.path}`,
        decision.body,
        tokens[decision.reviewer],
      );
      await runner.settled(run.id);
    }
    last = run.id;
  }

  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH ?? "/opt/pw-browsers/chromium",
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1360, height: 1060 },
      deviceScaleFactor: 2,
      colorScheme: "light",
    });
    // The dashboard keeps the reviewer token in sessionStorage; put it there before load.
    await page.addInitScript({
      content: `sessionStorage.setItem("clerk.reviewerToken", ${JSON.stringify(tokens[VIEWER])});`,
    });
    await page.goto(`${base}/#${last}`);
    await page.locator(".decision").waitFor();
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
