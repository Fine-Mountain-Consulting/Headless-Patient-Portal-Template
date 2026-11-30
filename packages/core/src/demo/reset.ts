/**
 * Demo reset: put a DEMO deployment back to a known state. Synthetic data
 * only; refused unless the caller has checked DEMO_MODE and the host.
 *
 * Testers click everything: they cancel visits, send messages, change the
 * demo passwords. A reset:
 *
 *  1. finds (or creates) each demo login in its role table and restores its
 *     name, password and active status;
 *  2. deletes every record connected to the demo patient (appointments,
 *     results, prescriptions, messages, documents, contacts, notes);
 *  3. restores the demo patient's profile and seeds fresh records dated from
 *     today (the same synthetic set as scripts/seed-demo.mjs used to write).
 *
 * Other patients, doctors and staff are never touched. Run by
 * scripts/seed-demo.mjs and, on Firebase, nightly by patientPortalDemoReset.
 */
import type { DemoLogin } from '../config.js';
import type { KnackClient } from '../knack/client.js';
import type { AppSnapshot } from '../knack/loader.js';
import type { KnackRecord } from '../knack/values.js';
import { ianaZone } from '../model/model.js';
import { addDaysYmd, zoned } from '../booking/slots.js';

export interface ResetResult {
  deleted: number;
  created: number;
  logins: string[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Writes are paced to stay well under Knack's ~10 requests/second per app. */
const PACE_MS = 140;

type Ref = { id: string };

export const resetDemo = async (opts: {
  knack: KnackClient;
  snapshot: AppSnapshot;
  logins: DemoLogin[];
  /** false: only delete the demo records (and leave the logins). */
  seed?: boolean;
  log?: (line: string) => void;
}): Promise<ResetResult> => {
  const { knack, snapshot, logins } = opts;
  const log = opts.log ?? (() => {});
  const seed = opts.seed ?? true;
  if (!logins.length) throw new Error('No demo logins (DEMO_LOGINS) to reset.');

  const obj = (name: string) => {
    const o = snapshot.objects.find((x) => x.name === name);
    if (!o) throw new Error(`No Knack table "${name}".`);
    const f = (field: string) => {
      const x = o.fields.find((y) => y.name === field);
      if (!x) throw new Error(`No field "${name}.${field}".`);
      return x.key;
    };
    return { key: o.key, f };
  };
  type O = ReturnType<typeof obj>;
  const roles = snapshot.template?.roles ?? {};
  const O = {
    patients: obj(roles.patient ?? 'Patients'),
    doctors: obj(roles.doctor ?? 'Doctors'),
    staff: obj(roles.staff ?? 'Medical Staff'),
    admins: obj(roles.admin ?? 'Headless Admin'),
    appts: obj('Appointments'),
    results: obj('Test Results'),
    rx: obj('Prescriptions'),
    messages: obj('Messages'),
    docs: obj('Documents'),
    contacts: obj('Emergency Contacts'),
    notes: obj('Notes'),
  };

  let created = 0;
  let deleted = 0;
  const create = async (o: O, values: Record<string, unknown>): Promise<string> => {
    await sleep(PACE_MS);
    const r = await knack.create(o.key, values);
    created += 1;
    return r.id;
  };
  const update = async (o: O, id: string, values: Record<string, unknown>) => {
    await sleep(PACE_MS);
    await knack.update(o.key, id, values);
  };
  const where = async (o: O, field: string, value: string): Promise<KnackRecord[]> =>
    (await knack.listAll(o.key, { filters: { match: 'and', rules: [{ field: o.f(field), operator: 'is', value }] } }, 2000)).records;

  // ── 1. Logins ───────────────────────────────────────────────────────────
  const roleTables: Array<[O, string]> = [
    [O.patients, 'patient'],
    [O.doctors, 'doctor'],
    [O.staff, 'staff'],
    [O.admins, 'admin'],
  ];
  const ids: Record<string, string> = {};
  for (const login of logins) {
    const email = login.email.toLowerCase();
    let table: [O, string] | undefined;
    let existing: KnackRecord | undefined;
    for (const t of roleTables) {
      [existing] = await where(t[0], 'Email', email);
      if (existing) {
        table = t;
        break;
      }
    }
    table ??= roleTables.find(([, role]) => login.label.toLowerCase().includes(role === 'staff' ? 'staff' : role));
    if (!table) {
      log(`  skip ${email}: no role table matches "${login.label}"`);
      continue;
    }
    const [o, role] = table;
    const values = {
      [o.f('Name')]: { first: 'Demo', last: login.label.replace(/^(demo|medical)\s+/i, '') || role },
      [o.f('Email')]: email,
      [o.f('Password')]: login.password,
      [o.f('User Status')]: 'active',
    };
    if (existing) await update(o, existing.id, values);
    ids[role] = existing ? existing.id : await create(o, values);
    log(`  ${existing ? 'reset  ' : 'created'} ${login.label} login`);
  }
  const P = ids.patient;
  if (!P) throw new Error('The demo logins need a Patient.');

  // ── 2. Delete everything connected to the demo patient ─────────────────
  // Children before parents: notes point at appointments.
  for (const o of [O.notes, O.results, O.rx, O.messages, O.docs, O.contacts, O.appts]) {
    for (const r of await where(o, 'Patient', P)) {
      await sleep(PACE_MS);
      await knack.delete(o.key, r.id).catch(() => undefined);
      deleted += 1;
    }
  }
  log(`  deleted ${deleted} demo records`);
  if (!seed) return { deleted, created, logins: Object.keys(ids) };

  // ── 3. People, profile and fresh records, dated from today ──────────────
  const doctors = (await knack.listAll(O.doctors.key, {}, 500)).records;
  const staffList = (await knack.listAll(O.staff.key, {}, 500)).records;
  const specialty = (r: KnackRecord) => String(r[`${O.doctors.f('Specialty')}_raw`] ?? '');
  const primary: Ref = (ids.doctor ? doctors.find((d) => d.id === ids.doctor) : undefined) ?? doctors[0]!;
  if (!primary) throw new Error('No doctors in the app.');
  const cardio: Ref = doctors.find((d) => specialty(d) === 'Cardiology') ?? doctors[1] ?? primary;
  const derm: Ref = doctors.find((d) => specialty(d) === 'Dermatology') ?? doctors[2] ?? primary;
  const nurse: Ref = (ids.staff ? staffList.find((s) => s.id === ids.staff) : undefined) ?? staffList[0]!;
  if (!nurse) throw new Error('No medical staff in the app.');

  const tz = ianaZone(snapshot.settings.timezone) ?? 'America/New_York';
  const today = zoned(Date.now(), tz).ymd;
  const day = (offset: number) => addDaysYmd(today, offset);
  const us = (ymd: string) => `${ymd.slice(5, 7)}/${ymd.slice(8, 10)}/${ymd.slice(0, 4)}`;
  const at = (offset: number, h: number, m = 0) => ({
    date: us(day(offset)),
    hours: String(h % 12 === 0 ? 12 : h % 12),
    minutes: String(m).padStart(2, '0'),
    am_pm: h < 12 ? 'AM' : 'PM',
  });
  const dateOnly = (offset: number) => ({ date: us(day(offset)) });
  // Lab reference numbers are unique in Knack: make them unique per patient.
  const ref = (base: string) => `${base}-${P.slice(-4).toUpperCase()}`;

  const pf = O.patients.f;
  await update(O.patients, P, {
    [pf('Doctor')]: [primary.id],
    [pf('Date of Birth')]: { date: '06/14/1984' },
    [pf('Phone')]: '(555) 014-2266',
    [pf('Address')]: { street: '100 Demo Way', city: 'Springfield', state: 'VT', zip: '05156' },
    [pf('Emergency Contact')]: 'Jordan Lee (spouse)',
    [pf('Emergency Phone')]: '(555) 019-9001',
  });

  const af = O.appts.f;
  const appt = (offset: number, h: number, m: number, doc: Ref, reason: string, status: string, minutes: number, notes = '') =>
    create(O.appts, {
      [af('Date of Appointment')]: at(offset, h, m),
      [af('Patient')]: [P],
      [af('Doctor')]: [doc.id],
      [af('Reason for Appointment')]: reason,
      [af('Status')]: status,
      [af('Duration')]: minutes,
      [af('Notes')]: notes,
      [af('Created By - Medical Staff')]: [nurse.id],
    });
  const aPhysical = await appt(-60, 10, 0, primary, 'Annual physical', 'Completed', 45, 'Fasting labs drawn at visit.');
  const aCardio = await appt(-21, 14, 30, cardio, 'Cardiology consult: occasional palpitations', 'Completed', 60);
  const aFollow = await appt(-10, 9, 15, primary, 'Follow-up on lab results', 'Completed', 30);
  await appt(-5, 11, 0, primary, 'Flu shot', 'Cancelled', 15, 'Patient rescheduled by phone.');
  await appt(0, 17, 0, primary, 'Blood pressure check', 'Scheduled', 20, 'Bring your home BP log.');
  await appt(3, 9, 30, cardio, 'Review Holter monitor results', 'Scheduled', 30);
  await appt(16, 10, 0, primary, '6-week follow-up: blood pressure and medication', 'Scheduled', 30);
  await appt(45, 13, 0, derm, 'Annual skin check', 'Scheduled', 20);

  const rf = O.results.f;
  const table = (rows: string[][]) =>
    `<table><thead><tr><th>Test</th><th>Result</th><th>Reference range</th></tr></thead><tbody>${rows
      .map(([t, v, r]) => `<tr><td>${t}</td><td>${v}</td><td>${r}</td></tr>`)
      .join('')}</tbody></table>`;
  const result = (type: string, offset: number, doc: Ref, status: string, html: string, labRef: string) =>
    create(O.results, {
      [rf('Patient')]: [P],
      [rf('Doctor')]: [doc.id],
      [rf('Test Type')]: type,
      [rf('Test Date')]: at(offset, 8, 30),
      [rf('Results')]: html,
      [rf('Status')]: status,
      [rf('Lab Reference Number')]: labRef,
      [rf('Added By - Medical Staff')]: [nurse.id],
    });
  await result('Complete Blood Count (CBC)', -59, primary, 'Reviewed',
    `<p><strong>All values within normal limits.</strong></p>${table([['WBC', '6.4 K/µL', '4.0–11.0'], ['Hemoglobin', '14.1 g/dL', '13.5–17.5'], ['Platelets', '251 K/µL', '150–400']])}`, ref('DEMO-LAB-10231'));
  await result('Lipid Panel', -59, primary, 'Reviewed',
    `<p>LDL is slightly above target. We’ll start a statin and recheck in 3 months.</p>${table([['Total cholesterol', '212 mg/dL', '&lt; 200'], ['LDL', '138 mg/dL', '&lt; 100'], ['HDL', '52 mg/dL', '&gt; 40'], ['Triglycerides', '110 mg/dL', '&lt; 150']])}`, ref('DEMO-LAB-10232'));
  await result('Hemoglobin A1C', -59, primary, 'Completed',
    `<p>A1C <strong>5.6%</strong>. Normal (below 5.7%).</p>`, ref('DEMO-LAB-10233'));
  await result('Electrocardiogram (EKG)', -21, cardio, 'Reviewed',
    `<p>Normal sinus rhythm, rate 72. No acute changes. Occasional premature atrial contractions, which are usually harmless. A 48-hour Holter monitor was ordered.</p>`, ref('DEMO-CARD-5521'));
  await result('Thyroid Panel', -9, primary, 'Pending', '', ref('DEMO-LAB-10301'));

  const xf = O.rx.f;
  const rx = (name: string, dose: string, html: string, offset: number, refills: number, status: string, doc: Ref) =>
    create(O.rx, {
      [xf('Patient')]: [P],
      [xf('Doctor')]: [doc.id],
      [xf('Medication Name')]: name,
      [xf('Dosage')]: dose,
      [xf('Instructions')]: html,
      [xf('Date Prescribed')]: dateOnly(offset),
      [xf('Refills Remaining')]: refills,
      [xf('Status')]: status,
      [xf('Logged By - Medical Staff')]: [nurse.id],
    });
  await rx('Lisinopril', '10 mg tablet, once daily', '<p>Take one tablet by mouth every morning. Check your blood pressure at home twice a week and bring the log to your next visit.</p><p>Call us if you feel dizzy or develop a dry cough.</p>', -10, 3, 'Active', primary);
  await rx('Atorvastatin', '20 mg tablet, once daily at bedtime', '<p>Take one tablet at bedtime. Avoid large amounts of grapefruit juice.</p>', -58, 1, 'Active', primary);
  await rx('Metoprolol succinate', '25 mg extended-release, once daily', '<p>Take one tablet daily. Do not crush or chew. Do not stop suddenly.</p>', -20, 0, 'Active', cardio);
  await rx('Amoxicillin', '500 mg capsule, three times daily for 10 days', '<p>Finish the full course even if you feel better.</p>', -120, 0, 'Completed', primary);

  const mf = O.messages.f;
  const msg = (doc: Ref | null, subject: string, html: string, offset: number, h: number, priority: string, read: boolean, fromStaff = false) =>
    create(O.messages, {
      [mf('Doctor')]: doc ? [doc.id] : [],
      [mf('Patient')]: [P],
      [mf('Subject')]: subject,
      [mf('Message Content')]: html,
      [mf('Date Sent')]: at(offset, h, 5),
      [mf('Priority')]: priority,
      [mf('Read Status')]: read,
      [mf('Medical Staff')]: fromStaff ? [nurse.id] : [],
    });
  await msg(primary, 'Your lab results are in', '<p>Hi! Your blood count and A1C look great. Your LDL cholesterol is a little high, so I’ve started you on atorvastatin. Details are under Test results.</p><p>Dr. Doolittle</p>', -57, 9, 'Normal', true);
  await msg(cardio, 'EKG results', '<p>Your EKG was reassuring. To be thorough we’d like you to wear a Holter monitor for 48 hours. The front desk will call to arrange it.</p>', -20, 15, 'Normal', true);
  await msg(primary, 'Starting lisinopril for blood pressure', '<p>Your readings have been consistently above 140/90, so we’re starting lisinopril 10 mg once daily. Please check your blood pressure at home twice a week.</p><p>If you feel lightheaded, sit down and send me a message.</p>', -9, 11, 'High', false);
  await msg(null, 'Appointment reminder', '<p>This is a reminder of your blood pressure check <strong>today at 5:00 PM</strong>. Please bring your home BP log. Reply here if you need to reschedule.</p>', -1, 10, 'Normal', false, true);
  await msg(primary, 'Question about my refill', '<p>Hi Dr. Doolittle, I have one refill left on atorvastatin. Should I request more now or wait until my follow-up?</p>', -2, 19, 'Low', true);
  await msg(cardio, 'Holter monitor instructions', '<p>Please keep the monitor dry and press the event button if you feel palpitations. We’ll review the results at your appointment in a few days.</p>', -3, 14, 'Normal', false);

  const df = O.docs.f;
  const doc = async (type: string, filename: string, title: string, lines: string[], offset: number, description: string) => {
    await sleep(PACE_MS);
    const asset = await knack.uploadAsset('file', demoPdf(title, lines), filename);
    return create(O.docs, {
      [df('Patient')]: [P],
      [df('Document Type')]: type,
      [df('Upload Date')]: at(offset, 10, 0),
      [df('File')]: asset.id,
      [df('Description')]: description,
      [df('Added By - Medical Staff')]: [nurse.id],
    });
  };
  await doc('Insurance Card', 'demo-insurance-card.pdf', 'DEMO HEALTH PLAN - MEMBER CARD', ['Member: Demo Patient', 'Member ID: DEMO-000-1234', 'Group: 99999', 'Plan: PPO Gold (synthetic)'], -61, '<p>Front and back of insurance card, scanned at check-in.</p>');
  await doc('Lab Report', 'demo-lipid-panel.pdf', 'DEMO LAB REPORT - LIPID PANEL', ['Total cholesterol 212 mg/dL', 'LDL 138 mg/dL', 'HDL 52 mg/dL', 'Triglycerides 110 mg/dL'], -58, '<p>Full lab report for the lipid panel.</p>');

  const cf = O.contacts.f;
  await create(O.contacts, { [cf('Name')]: 'Jordan Lee', [cf('Phone')]: '(555) 019-9001', [cf('Email')]: { email: 'jordan.demo@example.com' }, [cf('Address')]: { street: '100 Demo Way', city: 'Springfield', state: 'VT', zip: '05156' }, [cf('Patient')]: [P] });
  await create(O.contacts, { [cf('Name')]: 'Casey Rivera', [cf('Phone')]: '(555) 012-3456', [cf('Email')]: { email: 'casey.demo@example.com' }, [cf('Patient')]: [P] });

  const nf = O.notes.f;
  const note = (apptId: string, doc: Ref, offset: number, text: string) =>
    create(O.notes, { [nf('Date')]: at(offset, 12, 0), [nf('Note')]: text, [nf('Patient')]: [P], [nf('Doctor')]: [doc.id], [nf('Appointment')]: [apptId] });
  await note(aPhysical, primary, -60, 'Healthy adult. BP 142/91 (elevated). Ordered CBC, lipid panel, A1C. Recheck BP.');
  await note(aCardio, cardio, -21, 'Palpitations ~2x/week, no syncope. EKG: NSR with occasional PACs. Start metoprolol 25 mg; 48h Holter.');
  await note(aFollow, primary, -10, 'BP 146/92 on home log. Start lisinopril 10 mg daily. Statin started for LDL 138. Follow up 6 weeks.');

  log(`  created ${created} records`);
  return { deleted, created, logins: Object.keys(ids) };
};

/** A one-page PDF stamped as synthetic. */
const demoPdf = (title: string, lines: string[]): Blob => {
  const text = [title, '', ...lines, '', 'DEMO DOCUMENT - SYNTHETIC DATA - NOT A REAL RECORD'];
  const stream = `BT /F1 14 Tf 72 720 Td 18 TL ${text.map((l) => `(${l.replace(/[()\\]/g, '')}) Tj T*`).join(' ')} ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Blob([out], { type: 'application/pdf' });
};
