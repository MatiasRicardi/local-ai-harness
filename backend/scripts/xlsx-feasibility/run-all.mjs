// Spike harness runner: builds every fixture, spawns one isolated probe child
// per scenario with a hard timeout, and prints a results table plus JSON.
// Usage: node run-all.mjs [--json]
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fixtures, scenarios } from './fixtures.mjs';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const TIMEOUT_MS = 60_000;
const jsonOnly = process.argv.includes('--json');

function runProbe(probePath, fixturePath, scenario) {
  return new Promise((resolve) => {
    const started = Date.now();
    execFileAsync(
      process.execPath,
      [probePath, fixturePath, JSON.stringify(scenario)],
      { timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const wallMs = Date.now() - started;
        if (stdout.trim()) {
          try {
            const parsed = JSON.parse(stdout.trim());
            parsed.wallMs = wallMs;
            resolve(parsed);
            return;
          } catch {
            // fall through to error reporting below
          }
        }
        resolve({
          scenario: scenario.name,
          ok: false,
          error: {
            name: error?.killed ? 'TIMEOUT_OR_SIGNAL' : 'PROBE_CRASH',
            message: String(error?.message ?? stderr ?? 'no output').slice(0, 300),
          },
          wallMs,
          peakRssKb: null,
        });
      },
    );
  });
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), 'xlsx-spike-'));
  const results = [];
  try {
    // Materialize fixtures once; record compressed sizes for the report.
    const fixturePaths = {};
    const fixtureSizes = {};
    for (const [name, build] of Object.entries(fixtures)) {
      const bytes = build();
      const path = join(workDir, `${name}.xlsx`);
      writeFileSync(path, bytes);
      fixturePaths[name] = path;
      fixtureSizes[name] = bytes.length;
    }
    if (!jsonOnly) {
      console.log('Fixture sizes (compressed archive bytes):');
      for (const [name, size] of Object.entries(fixtureSizes)) {
        console.log(`  ${name}: ${size.toLocaleString('en-US')} B`);
      }
      console.log('');
    }

    for (const scenario of scenarios) {
      const result = await runProbe(
        join(here, 'probe.mjs'),
        fixturePaths[scenario.fixture],
        { ...scenario, name: scenario.name },
      );
      results.push({ ...result, fixture: scenario.fixture, note: scenario.note ?? null });
      if (!jsonOnly) {
        const status = result.ok ? 'OK  ' : 'ERR ';
        const err = result.error ? `${result.error.name}: ${result.error.message}` : '';
        const rss = result.peakRssKb != null ? `${(result.peakRssKb / 1024).toFixed(1)} MB` : 'n/a';
        console.log(
          `${status} ${scenario.name.padEnd(28)} rows=${String(result.stats?.rows ?? '-').padEnd(8)} ` +
            `cells=${String(result.stats?.cells ?? '-').padEnd(7)} peakRSS=${rss.padEnd(9)} ` +
            `wall=${String(result.wallMs).padStart(6)}ms ${err}`,
        );
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  if (jsonOnly) {
    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  } else {
    console.log('');
    console.log(`Done: ${results.filter((r) => r.ok).length}/${results.length} scenarios OK.`);
  }
}

main().catch((err) => {
  console.error('runner failed:', err);
  process.exit(1);
});