// Post an example ticket to a running factory.
//   npm run ticket -- examples/tickets/research-decision.json
//   FACTORY_URL=http://localhost:8700 node examples/create-ticket.mjs <file.json> [more.json ...]
// The JSON has the same fields as the board's "New ticket" form:
//   title, description, acceptance?, pipeline, priority? (1 high, 2 normal, 3 low),
//   outputs? (ids the pipeline offers, e.g. ["short","slides_pptx"]), output_notes?
import fs from 'node:fs';

const base = process.env.FACTORY_URL ?? 'http://localhost:8700';
const files = process.argv.slice(2);
if (!files.length) {
  console.error('Usage: npm run ticket -- examples/tickets/<file>.json');
  process.exit(1);
}
for (const file of files) {
  const body = JSON.parse(fs.readFileSync(file, 'utf8'));
  let res;
  try {
    res = await fetch(`${base}/api/tickets`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    console.error(`Could not reach the factory at ${base}. Start it first: npm run demo (mock agents) or npm start.`);
    process.exit(1);
  }
  const out = await res.json();
  if (!res.ok) { console.error(`${file}: ${out.error}`); process.exitCode = 1; continue; }
  console.log(`${out.key} created from ${file}: ${base}/#/ticket/${out.id}`);
}
