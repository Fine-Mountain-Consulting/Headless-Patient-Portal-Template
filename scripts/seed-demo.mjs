// Reset the DEMO data: restore the demo logins (DEMO_LOGINS in .env) and
// replace every record connected to the demo patient with fresh SYNTHETIC
// records dated from today: appointments (past, today, upcoming, cancelled),
// test results, medications, messages, documents, emergency contacts and
// visit notes.
//
//   KNACK_API_KEY=... node scripts/seed-demo.mjs            # reset and seed
//   KNACK_API_KEY=... node scripts/seed-demo.mjs --remove   # delete the demo records only
//
// Safe to repeat. Records of other patients are never touched. The same code
// runs nightly on Firebase (patientPortalDemoReset) when DEMO_MODE=true.
// Create the logins first with scripts/demo-logins.mjs.
//
// NEVER run this against a HIPAA tenant: it refuses the GovCloud host.
import { existsSync, readFileSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');
const remove = process.argv.includes('--remove');
const { KNACK_APP_ID: APP, KNACK_API_KEY: KEY, DEMO_LOGINS } = process.env;
const HOST = (process.env.KNACK_API_HOST || 'https://api.knack.com/v1').replace(/\/+$/, '');

if (!APP || !KEY) throw new Error('Set KNACK_APP_ID and KNACK_API_KEY (pass the key on the command line, never in a file).');
if (/usgc/i.test(HOST)) throw new Error('Refusing to seed demo data on a HIPAA/GovCloud tenant.');
if (!DEMO_LOGINS) throw new Error('Set DEMO_LOGINS in .env (scripts/demo-logins.mjs prints it).');

const core = await import('../packages/core/dist/index.js');
const snapshot = JSON.parse(readFileSync('.knack/snapshot.json', 'utf8'));
const logins = DEMO_LOGINS.split(';').map((s) => s.split('|')).filter((p) => p.length === 3).map(([label, email, password]) => ({ label, email, password }));

const result = await core.resetDemo({
  knack: new core.KnackClient(APP, KEY, HOST),
  snapshot,
  logins,
  seed: !remove,
  log: (line) => console.log(line),
});
console.log(`\nDone: ${result.deleted} deleted, ${result.created} created.`);
