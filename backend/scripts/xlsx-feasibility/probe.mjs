// Child-process probe for the XLSX feasibility spike.
// Loads one fixture with one scenario and prints a single JSON line.
// Runs in its own Node process so a misbehaving fixture cannot take down the
// runner; in production terms this mirrors the required child-process
// isolation for untrusted workbooks (never on the Fastify event loop).
import { readFileSync } from 'node:fs';
import { loadWorkbookStream } from '@office-kit/xlsx/streaming';
import { fromFile } from '@office-kit/xlsx/node';

const [fixturePath, scenarioJson] = process.argv.slice(2);
if (!fixturePath || !scenarioJson) {
  console.error('usage: node probe.mjs <fixturePath> <scenarioJson>');
  process.exit(2);
}
const scenario = JSON.parse(scenarioJson);

/** Peak RSS (VmHWM) from /proc/self/status; null where unavailable. */
function peakRssKb() {
  try {
    const match = readFileSync('/proc/self/status', 'utf8').match(/VmHWM:\s+(\d+) kB/);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

const result = { scenario: scenario.name, ok: false, error: null, stats: {} };

try {
  const wb = await loadWorkbookStream(fromFile(fixturePath), scenario.opts);
  result.stats.sheetNames = wb.sheetNames;
  const sheetNames = scenario.allSheets ? wb.sheetNames : wb.sheetNames.slice(0, 1);

  let rows = 0;
  let cells = 0;
  const firstRows = [];
  for (const name of sheetNames) {
    const worksheet = wb.openWorksheet(name);
    for await (const row of worksheet.iterRows(scenario.iterOpts)) {
      rows += 1;
      cells += row.length;
      if (firstRows.length < 3) {
        firstRows.push(row.map((c) => ({ row: c.row, col: c.col, value: c.value })));
      }
      if (scenario.stopAfterRows && rows >= scenario.stopAfterRows) break;
    }
  }
  await wb.close();
  result.ok = true;
  result.stats.rows = rows;
  result.stats.cells = cells;
  result.stats.firstRows = firstRows;
} catch (err) {
  result.error = {
    name: err?.name ?? 'UnknownError',
    message: String(err?.message ?? err).slice(0, 300),
  };
}

result.peakRssKb = peakRssKb();
result.heapUsedMb = Math.round(process.memoryUsage().heapUsed / 1048576);
process.stdout.write(`${JSON.stringify(result)}\n`);