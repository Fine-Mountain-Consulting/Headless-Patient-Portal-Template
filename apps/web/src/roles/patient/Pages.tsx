import { useMemo, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import {
  CalendarDaysIcon,
  EnvelopeIcon,
  MapPinIcon,
  PencilSquareIcon,
  PhoneIcon,
  PlusIcon,
  TrashIcon,
} from '@heroicons/react/24/outline';
import { Button, ConfirmDialog, cx, MonthCalendar, PageHeader, type CalendarEvent } from '../../ui';
import { useSession } from '../../lib/session';
import { asAddress, asText, refName, useCreate, useDelete, useList, type Rec } from '../../lib/records';
import { entityOf, useSchema, type EntityInfo } from '../../lib/schema';
import { age, dayKey, formatDate, formatDateLong, formatTime, relative } from '../../lib/format';
import { useTitle } from '../../lib/hooks';
import { RecordForm } from '../../components/fields';
import { EntityTable } from '../../components/EntityTable';
import { CreateDrawer, RecordDrawer } from '../../components/RecordDrawer';
import { Avatar, Empty, Page, Panel, SafeHtml, SkeletonRows, StatusPill, useToast } from '../../components/ui';
import { isCancelled, splitAppointments } from '../shared/cards';
import { RefillPill } from './Home';
import { NotAvailable } from '../shared/EntityPages';

/** Opens the drawer named in ?open=… and keeps the URL in step. */
const useOpenParam = (key = 'open') => {
  const [params, setParams] = useSearchParams();
  const id = params.get(key);
  const set = (next: string | null) =>
    setParams(
      (p) => {
        const q = new URLSearchParams(p);
        if (next) q.set(key, next);
        else q.delete(key);
        return q;
      },
      { replace: true },
    );
  return [id, set] as const;
};

const Segmented = <T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: Array<{ id: T; label: string; count?: number }> }) => (
  <div role="tablist" className="inline-flex rounded-xl bg-steel-100 p-1">
    {options.map((o) => (
      <button
        key={o.id}
        role="tab"
        type="button"
        aria-selected={value === o.id}
        onClick={() => onChange(o.id)}
        className={cx(
          'rounded-lg px-4 py-1.5 text-sm font-medium transition',
          value === o.id ? 'bg-white text-steel-900 shadow-sm' : 'text-steel-600 hover:text-steel-900',
        )}
      >
        {o.label}
        {o.count !== undefined && <span className="ml-1.5 text-steel-400">{o.count}</span>}
      </button>
    ))}
  </div>
);

/** Whether this user can book online (the Online booking feature, or a Knack booking form). */
export const useBookingEnabled = (): boolean => {
  const q = useQuery({ queryKey: ['booking'], queryFn: () => api<{ enabled: boolean }>('/booking'), staleTime: 60_000 });
  return Boolean(q.data?.enabled);
};

const usePatientEntity = (slug: string) => {
  const { data: schema } = useSchema();
  return { schema, entity: entityOf(schema, slug) };
};


// ── Appointments ──────────────────────────────────────────────────────────

export const PatientAppointments = () => {
  useTitle('Appointments');
  const { schema, entity } = usePatientEntity('appointments');
  const navigate = useNavigate();
  const [tab, setTab] = useState<'table' | 'calendar'>('table');
  const [month, setMonth] = useState(() => new Date());
  const [openId, setOpen] = useOpenParam();
  const booking = useBookingEnabled();
  const list = useList('appointments', { rows: 1000, sort: 'dateOfAppointment', order: 'asc', source: 'patient-appointments' }, Boolean(entity?.can.read));
  const { upcoming } = useMemo(() => splitAppointments(list.data?.records ?? []), [list.data]);
  const events = useMemo<CalendarEvent[]>(
    () =>
      (list.data?.records ?? []).map((a) => ({
        id: a.id,
        date: dayKey(a.dateOfAppointment),
        label: `${formatTime(a.dateOfAppointment)} ${refName(a.doctor)}`,
        tone: isCancelled(a) ? 'danger' : /complete/i.test(asText(a.status)) ? 'success' : 'info',
      })),
    [list.data],
  );
  if (!schema) return null;
  if (!entity?.can.read) return <NotAvailable />;

  return (
    <Page>
      <PageHeader
        title="Appointments"
        description={booking ? 'Your visits with your care team.' : 'Visits booked with your care team. To book or change one, send a message or call the office.'}
        actions={
          booking && (
            <Button variant="primary" icon={<PlusIcon className="h-4 w-4" />} onClick={() => navigate('/patient/book')}>
              Book appointment
            </Button>
          )
        }
      />
      <Segmented
        value={tab}
        onChange={setTab}
        options={[
          { id: 'table', label: 'All appointments', count: list.data ? list.data.records.length : undefined },
          { id: 'calendar', label: 'Calendar' },
        ]}
      />
      {tab === 'calendar' ? (
        <MonthCalendar month={month} onMonthChange={setMonth} events={events} loading={list.isLoading} onEventClick={(e) => setOpen(e.id)} />
      ) : (
        <>
          {upcoming.length === 0 && !list.isLoading && booking && (
            <Empty
              icon={<CalendarDaysIcon className="h-6 w-6" />}
              title="No upcoming appointments"
              action={<Button variant="primary" onClick={() => navigate('/patient/book')}>Book an appointment</Button>}
            >
              Pick a time that works for you.
            </Empty>
          )}
          <EntityTable
            entity={entity}
            columns={['dateOfAppointment', 'doctor', 'reasonForAppointment', 'status'].filter((c) => entity.readFields.includes(c))}
            defaultSort={{ field: 'dateOfAppointment', order: 'desc' }}
            onOpen={(r) => setOpen(r.id)}
            emptyTitle="No appointments yet"
            emptyDescription={booking ? undefined : 'When your care team books a visit, it will show up here.'}
            source="patient-appointments"
          />
        </>
      )}
      <RecordDrawer
        entity={entity}
        id={openId}
        onClose={() => setOpen(null)}
        source="patient-appointments"
        title={(r) => formatDateLong(r.dateOfAppointment)}
        renderBody={(r) => (
          <div className="space-y-5">
            <div className="flex items-center gap-3">
              <StatusPill value={r.status} />
              {!isCancelled(r) && <span className="text-sm text-steel-500">{relative(r.dateOfAppointment)}</span>}
            </div>
            <DetailList
              items={[
                ['Time', formatTime(r.dateOfAppointment)],
                ['With', refName(r.doctor)],
                ['Reason', asText(r.reasonForAppointment)],
                ['Length', typeof r.duration === 'number' ? `${r.duration} minutes` : ''],
                ['Notes', asText(r.notes)],
              ]}
            />
          </div>
        )}
      />
    </Page>
  );
};


export const DetailList = ({ items }: { items: Array<[string, ReactNode]> }) => (
  <dl className="divide-y divide-steel-100 rounded-xl border border-steel-200">
    {items
      .filter(([, v]) => v !== '' && v !== null && v !== undefined)
      .map(([k, v]) => (
        <div key={k} className="grid grid-cols-3 gap-4 px-4 py-3">
          <dt className="text-sm text-steel-500">{k}</dt>
          <dd className="col-span-2 whitespace-pre-line text-sm text-steel-900">{v}</dd>
        </div>
      ))}
  </dl>
);

// ── Test results ──────────────────────────────────────────────────────────

export const PatientResults = () => {
  useTitle('Test results');
  const { schema, entity } = usePatientEntity('test-results');
  const [openId, setOpen] = useOpenParam();
  if (!schema) return null;
  if (!entity?.can.read) return <NotAvailable />;
  return (
    <Page>
      <PageHeader title="Test results" description="Lab and imaging results your care team has released to you." />
      <EntityTable
        entity={entity}
        columns={['testType', 'testDate', 'doctor', 'status'].filter((c) => entity.readFields.includes(c))}
        defaultSort={{ field: 'testDate', order: 'desc' }}
        onOpen={(r) => setOpen(r.id)}
        emptyTitle="No test results yet"
        emptyDescription="Results appear here once your care team releases them."
        source="patient-results"
      />
      <RecordDrawer
        entity={entity}
        id={openId}
        onClose={() => setOpen(null)}
        source="patient-results"
        title={(r) => asText(r.testType) || 'Test result'}
        renderBody={(r) => (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center gap-3">
              <StatusPill value={r.status} />
              <span className="text-sm text-steel-500">{formatDateLong(r.testDate)}</span>
            </div>
            {asText(r.results) ? (
              <div className="rounded-xl border border-steel-200 bg-white p-4">
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-steel-500">Results</h3>
                <SafeHtml html={r.results} className="text-[15px]" />
              </div>
            ) : (
              <p className="text-sm text-steel-500">No details have been added to this result.</p>
            )}
            <DetailList
              items={[
                ['Ordered by', refName(r.doctor)],
                ['Lab reference', asText(r.labReferenceNumber)],
              ]}
            />
            <p className="text-xs text-steel-500">Questions about a result? Send your care team a message. They’ll explain what it means for you.</p>
          </div>
        )}
      />
    </Page>
  );
};

// ── Medications ───────────────────────────────────────────────────────────


export const PatientMedications = () => {
  useTitle('Medications');
  const { schema, entity } = usePatientEntity('prescriptions');
  const [openId, setOpen] = useOpenParam();
  if (!schema) return null;
  if (!entity?.can.read) return <NotAvailable />;
  return (
    <Page>
      <PageHeader title="Medications" description="Prescriptions from your care team. Always follow the instructions on your pharmacy label." />
      <EntityTable
        entity={entity}
        columns={['medicationName', 'dosage', 'status', 'datePrescribed', 'doctor', 'refillsRemaining'].filter((c) => entity.readFields.includes(c))}
        defaultSort={{ field: 'datePrescribed', order: 'desc' }}
        onOpen={(r) => setOpen(r.id)}
        emptyTitle="No medications"
        source="patient-medications"
      />
      <RecordDrawer
        entity={entity}
        id={openId}
        onClose={() => setOpen(null)}
        source="patient-medications"
        title={(r) => asText(r.medicationName)}
        renderBody={(r) => (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill value={r.status} />
              <RefillPill refills={r.refillsRemaining} />
            </div>
            <DetailList
              items={[
                ['Dosage', asText(r.dosage)],
                ['Prescribed by', refName(r.doctor)],
                ['Prescribed on', formatDate(r.datePrescribed)],
              ]}
            />
            {asText(r.instructions) && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-4">
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-amber-800">How to take it</h3>
                <SafeHtml html={r.instructions} className="text-[15px] text-steel-800" />
              </div>
            )}
          </div>
        )}
      />
    </Page>
  );
};

// ── Messages ──────────────────────────────────────────────────────────────

export const PatientMessages = () => {
  useTitle('Messages');
  const { schema, entity } = usePatientEntity('messages');
  const [openId, setOpen] = useOpenParam();
  const [compose, setCompose] = useOpenParam('compose');
  const create = useCreate('messages');
  const toast = useToast();
  if (!schema) return null;
  if (!entity?.can.read) return <NotAvailable />;
  const canSend = entity.can.create;
  return (
    <Page>
      <PageHeader
        title="Messages"
        description="Secure messages with your care team. For anything urgent, call the office or 911."
        actions={
          canSend && (
            <Button variant="primary" icon={<PencilSquareIcon className="h-4 w-4" />} onClick={() => setCompose('1')}>
              New message
            </Button>
          )
        }
      />
      <EntityTable
        entity={entity}
        columns={['dateSent', 'subject', 'doctor', 'priority'].filter((c) => entity.readFields.includes(c))}
        defaultSort={{ field: 'dateSent', order: 'desc' }}
        onOpen={(r) => setOpen(r.id)}
        emptyTitle="No messages yet"
        emptyDescription="Ask a question, request a refill, or follow up on a visit."
        source="patient-messages"
      />
      <RecordDrawer
        entity={entity}
        id={openId}
        onClose={() => setOpen(null)}
        source="patient-messages"
        title={(r) => asText(r.subject) || '(No subject)'}
        renderBody={(r) => (
          <div className="space-y-5">
            <div className="flex items-center gap-3">
              <Avatar name={refName(r.doctor) || 'Care team'} />
              <div>
                <p className="font-medium text-steel-900">{refName(r.doctor) || 'Care team'}</p>
                <p className="text-sm text-steel-500">{formatDateLong(r.dateSent)} {formatTime(r.dateSent) && `at ${formatTime(r.dateSent)}`}</p>
              </div>
              <StatusPill value={r.priority} className="ml-auto" />
            </div>
            {asText(r.messageContent) ? (
              <div className="rounded-xl border border-steel-200 bg-white p-4">
                <SafeHtml html={r.messageContent} className="text-[15px]" />
              </div>
            ) : (
              <p className="rounded-xl bg-steel-50 p-4 text-sm text-steel-500">The message text isn’t shown here.</p>
            )}
            {canSend && (
              <Button
                variant="secondary"
                icon={<PencilSquareIcon className="h-4 w-4" />}
                onClick={() => {
                  setOpen(null);
                  setCompose('1');
                }}
              >
                Write a reply
              </Button>
            )}
          </div>
        )}
      />
      <CreateDrawer open={Boolean(compose)} onClose={() => setCompose(null)} title="New message" description="Your care team usually replies within 2 business days.">
        <RecordForm
          entity={entity}
          mode="create"
          fields={['doctor', 'subject', 'messageContent']}
          labels={{ doctor: 'To', messageContent: 'Message' }}
          submitLabel="Send message"
          onCancel={() => setCompose(null)}
          onSubmit={async (values) => {
            await create.mutateAsync({ values, source: 'patient-messages' });
            toast('Message sent');
            setCompose(null);
          }}
        />
      </CreateDrawer>
    </Page>
  );
};

// ── Documents ─────────────────────────────────────────────────────────────


export const PatientDocuments = () => {
  useTitle('Documents');
  const { schema, entity } = usePatientEntity('documents');
  const [openId, setOpen] = useOpenParam();
  const [upload, setUpload] = useOpenParam('upload');
  const create = useCreate('documents');
  const toast = useToast();
  if (!schema) return null;
  if (!entity?.can.read) return <NotAvailable />;
  return (
    <Page>
      <PageHeader
        title="Documents"
        description="Forms, letters and files shared between you and your care team."
        actions={
          entity.can.create && (
            <Button variant="primary" icon={<PlusIcon className="h-4 w-4" />} onClick={() => setUpload('1')}>
              Upload
            </Button>
          )
        }
      />
      <EntityTable
        entity={entity}
        columns={['documentType', 'file', 'uploadDate', 'description'].filter((c) => entity.readFields.includes(c))}
        defaultSort={{ field: 'uploadDate', order: 'desc' }}
        onOpen={(r) => setOpen(r.id)}
        emptyTitle="No documents yet"
        emptyDescription="Upload insurance cards, referral letters, or forms your care team asked for."
        source="patient-documents"
      />
      <RecordDrawer entity={entity} id={openId} onClose={() => setOpen(null)} source="patient-documents" title={(r) => asText(r.documentType) || 'Document'} />
      <CreateDrawer open={Boolean(upload)} onClose={() => setUpload(null)} title="Upload a document" description="Files are sent securely to your care team. Up to 20 MB.">
        <RecordForm
          entity={entity}
          mode="create"
          fields={['file', 'documentType', 'description']}
          labels={{ documentType: 'What is it?', description: 'Anything we should know? (optional)' }}
          submitLabel="Upload"
          onCancel={() => setUpload(null)}
          onSubmit={async (values) => {
            await create.mutateAsync({ values, source: 'patient-documents' });
            toast('Document uploaded');
            setUpload(null);
          }}
        />
      </CreateDrawer>
    </Page>
  );
};

// ── Profile & emergency contacts ──────────────────────────────────────────

export const PatientProfile = () => {
  useTitle('My profile');
  const { me } = useSession();
  const { schema, entity: patients } = usePatientEntity('patients');
  const contacts = entityOf(schema, 'emergency-contacts');
  const self = useList('patients', { source: 'patient-profile' }, Boolean(patients?.can.read));
  const record = self.data?.records[0];
  if (!schema) return null;

  return (
    <Page>
      <PageHeader title="My profile" />
      <Panel className="p-6">
        <div className="flex items-center gap-4">
          <Avatar name={me?.user.name ?? ''} size="xl" />
          <div className="min-w-0">
            <p className="truncate text-xl font-semibold text-steel-900">{me?.user.name}</p>
            <p className="truncate text-sm text-steel-500">{me?.user.email}</p>
          </div>
        </div>
        {record && (
          <dl className="mt-6 grid gap-4 border-t border-steel-100 pt-6 sm:grid-cols-2">
            {[
              ['Date of birth', asText(record.dateOfBirth) && `${formatDate(record.dateOfBirth)} (age ${age(record.dateOfBirth)})`],
              ['Phone', asText(record.phone)],
              ['Address', asAddress(record.address)?.full],
              ['Primary doctor', refName(record.doctor)],
            ]
              .filter(([, v]) => v)
              .map(([k, v]) => (
                <div key={k}>
                  <dt className="text-xs font-medium uppercase tracking-wide text-steel-500">{k}</dt>
                  <dd className="mt-1 text-sm text-steel-900">{v}</dd>
                </div>
              ))}
          </dl>
        )}
        <p className="mt-6 text-sm text-steel-500">To update your personal details, contact the office. They keep your record accurate for your care and billing.</p>
      </Panel>
      {contacts?.can.read && <EmergencyContacts entity={contacts} />}
    </Page>
  );
};

const EmergencyContacts = ({ entity }: { entity: EntityInfo }) => {
  const toast = useToast();
  const list = useList('emergency-contacts', { rows: 50, sort: 'name', order: 'asc', source: 'patient-profile' });
  const create = useCreate('emergency-contacts');
  const del = useDelete('emergency-contacts');
  const [adding, setAdding] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Rec | null>(null);
  const records = list.data?.records ?? [];

  return (
    <section className="space-y-3" aria-labelledby="ec">
      <div className="flex items-end justify-between">
        <div>
          <h2 id="ec" className="text-base font-semibold text-steel-900">
            Emergency contacts
          </h2>
          <p className="text-sm text-steel-500">People we can call if something happens.</p>
        </div>
        {entity.can.create && (
          <Button variant="secondary" icon={<PlusIcon className="h-4 w-4" />} onClick={() => setAdding(true)}>
            Add
          </Button>
        )}
      </div>
      {list.isLoading ? (
        <SkeletonRows rows={1} />
      ) : records.length === 0 ? (
        <Empty icon={<PhoneIcon className="h-6 w-6" />} title="No emergency contacts" action={entity.can.create && <Button variant="primary" onClick={() => setAdding(true)}>Add a contact</Button>}>
          Add at least one person we can reach in an emergency.
        </Empty>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {records.map((c) => (
            <div key={c.id} className="rounded-2xl border border-steel-200 bg-white p-5 shadow-sm">
              <div className="flex items-start gap-3">
                <Avatar name={asText(c.name)} />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-semibold text-steel-900">{asText(c.name)}</p>
                  <ul className="mt-2 space-y-1 text-sm text-steel-600">
                    {asText(c.phone) && (
                      <li className="flex items-center gap-2">
                        <PhoneIcon className="h-4 w-4 text-steel-400" aria-hidden="true" />
                        <a href={`tel:${asText(c.phone).replace(/[^\d+]/g, '')}`} className="hover:underline">
                          {asText(c.phone)}
                        </a>
                      </li>
                    )}
                    {asText(c.email) && (
                      <li className="flex items-center gap-2 truncate">
                        <EnvelopeIcon className="h-4 w-4 text-steel-400" aria-hidden="true" />
                        {asText(c.email)}
                      </li>
                    )}
                    {asAddress(c.address)?.full && (
                      <li className="flex items-start gap-2">
                        <MapPinIcon className="mt-0.5 h-4 w-4 shrink-0 text-steel-400" aria-hidden="true" />
                        {asAddress(c.address)?.full}
                      </li>
                    )}
                  </ul>
                </div>
              </div>
              <div className="mt-4 flex justify-end gap-1 border-t border-steel-100 pt-3">
                {entity.can.update && (
                  <Button size="sm" variant="ghost" icon={<PencilSquareIcon className="h-4 w-4" />} onClick={() => setEditId(c.id)}>
                    Edit
                  </Button>
                )}
                {entity.can.delete && (
                  <Button size="sm" variant="ghost" className="text-red-700 hover:bg-red-50" icon={<TrashIcon className="h-4 w-4" />} onClick={() => setDeleting(c)}>
                    Remove
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      <CreateDrawer open={adding} onClose={() => setAdding(false)} title="Add emergency contact">
        <RecordForm
          entity={entity}
          mode="create"
          fields={['name', 'phone', 'email', 'address']}
          onCancel={() => setAdding(false)}
          onSubmit={async (values) => {
            await create.mutateAsync({ values, source: 'patient-profile' });
            toast('Contact added');
            setAdding(false);
          }}
        />
      </CreateDrawer>
      <RecordDrawer entity={entity} id={editId} onClose={() => setEditId(null)} source="patient-profile" editFields={['name', 'phone', 'email', 'address']} />
      <ConfirmDialog
        open={Boolean(deleting)}
        onClose={() => setDeleting(null)}
        destructive
        title={`Remove ${asText(deleting?.name)}?`}
        message="They’ll no longer be listed as one of your emergency contacts."
        confirmLabel="Remove"
        onConfirm={async () => {
          if (!deleting) return;
          try {
            await del.mutateAsync({ id: deleting.id, source: 'patient-profile' });
            toast('Contact removed');
          } catch (e) {
            toast((e as Error).message, 'error');
          }
          setDeleting(null);
        }}
      />
    </section>
  );
};
