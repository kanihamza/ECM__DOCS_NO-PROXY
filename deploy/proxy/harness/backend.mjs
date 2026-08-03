#!/usr/bin/env node
/**
 * Harness — systems of record.
 *
 * Stands in for the Power Automate flows and the SharePoint document library. It is a
 * STUB in the sense that no Microsoft service is involved, and NOT a stub in the sense that
 * matters: it actually stores what it is sent, and answers later reads from what it stored.
 * A submission made through the proxy can be read back through the proxy, and a document
 * uploaded through the proxy has its bytes held here and its digest checked.
 *
 * That distinction is the whole reason this exists. A mock that returns `{ok:true}` proves
 * the proxy can reach something. It cannot show you that the reference minted at intake is
 * the one the status route finds, that the email re-check refuses a wrong address, or that
 * the bytes that arrived are the bytes that were declared.
 *
 * EVERY endpoint is signature-protected in the same shape as the real thing —
 * `?sig=<value>` — so the containment properties are exercised the way they will be in
 * production, and the harness refuses a call that arrives without the signature it issued.
 *
 * Control plane, for driving failure states the happy path never reaches:
 *   POST /_control/fault  {key, mode}   mode: ok | error | hang | slow | notfound
 *   GET  /_control/state                everything stored, and every call received
 *   POST /_control/reset                clear stored state
 */

import http from 'node:http';
import crypto from 'node:crypto';

/** Plausible responses per contract, so a caller sees shaped data rather than `{ok:true}`. */
const RESPONSES = {
  FETCH_ALL: () => ({ ok: true, correspondence: [], emails: [], activities: [], lookups: {} }),
  FETCH_ACTIVITIES: () => ({ ok: true, activities: [{ id: 'ACT-1001', subject: 'Sample activity', status: 'open' }] }),
  REFERENCE_DATA: () => ({ ok: true, directorates: ['DGO', 'ICT', 'Legal'], categories: ['General Correspondence'] }),
  GET_DOCS: () => ({ ok: true, documents: [{ name: 'sample.pdf', webUrl: 'https://library.local/sample.pdf' }] }),
  FETCH_EMAIL_ATTACHMENTS: () => ({ ok: true, attachments: [] }),
  SINGLE_ASSIGNMENT: b => ({ ok: true, assigned: true, activityId: b?.payload?.activityId || null }),
  BULK_ASSIGNMENT: b => ({ ok: true, assigned: (b?.payload?.items || []).length }),
  BULK_ASSIGNMENT_DIRECT: b => ({ ok: true, assigned: (b?.payload?.items || []).length }),
  DYNAMIC_ACTIONS: b => ({ ok: true, action: b?.action || b?.payload?.action || 'dynamicGlobalAction' }),
  EMAIL: () => ({ ok: true, dispatched: true }),
  DISPATCH_OUTBOUND: () => ({ ok: true, dispatched: true, reference: 'OUT-0001' }),
  ARCHIVE_REFERENCE: () => ({ ok: true, archived: true }),
  EMAIL_RELATED_TASK: () => ({ ok: true, taskCreated: true }),
  AI_EMAIL_ANALYSIS: () => ({ ok: true, summary: 'Harness summary.', priority: 'normal' }),
  AI_DOC_ANALYSIS: () => ({ ok: true, summary: 'Harness document summary.', entities: [] }),
  AI_CHAT: () => ({ ok: true, reply: 'This is the harness assistant.' }),
  OTP_GENERATE: () => ({ ok: true, sent: true }),
  OTP_VERIFY: () => ({ ok: true, verified: true }),
  SUBSIDIARY_ACTIONS: () => ({ ok: true, actions: [] }),
};

export function startBackend({ port = 0, host = '127.0.0.1', signature } = {}) {
  const sig = signature || crypto.randomBytes(32).toString('base64url');

  const store = {
    submissions: new Map(),   // referenceId -> record
    documents: [],            // { reference, filename, bytes, sha256, at, channel }
    supportCases: [],
    calls: [],                // every request received
  };
  const faults = new Map();   // KEY -> mode

  const record = c => { store.calls.push(c); if (store.calls.length > 1000) store.calls.shift(); };
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', ...headers });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks);

      /* ── control plane ── */
      if (url.pathname.startsWith('/_control/')) {
        if (url.pathname === '/_control/state') {
          return send(res, 200, {
            submissions: [...store.submissions.values()],
            documents: store.documents.map(d => ({ ...d, bytes: undefined, size: d.bytes.length })),
            supportCases: store.supportCases,
            calls: store.calls.slice(-200),
            faults: Object.fromEntries(faults),
          });
        }
        if (url.pathname === '/_control/reset' && req.method === 'POST') {
          store.submissions.clear(); store.documents.length = 0;
          store.supportCases.length = 0; store.calls.length = 0; faults.clear();
          return send(res, 200, { ok: true });
        }
        if (url.pathname === '/_control/fault' && req.method === 'POST') {
          let b = {}; try { b = JSON.parse(raw.toString('utf8') || '{}'); } catch { /* ignore */ }
          if (!b.key) return send(res, 400, { error: 'key required' });
          if (!b.mode || b.mode === 'ok') faults.delete(b.key); else faults.set(b.key, b.mode);
          return send(res, 200, { ok: true, faults: Object.fromEntries(faults) });
        }
        return send(res, 404, { error: 'unknown_control' });
      }

      const m = /^\/flows\/([A-Z_]+)$/.exec(url.pathname);
      if (!m) return send(res, 404, { error: 'no_such_flow' });
      const key = m[1];

      /* The signature is checked, exactly as a real trigger would. A harness that accepts
         an unsigned call cannot show you that the proxy is actually supplying the URL it
         was configured with. */
      if (url.searchParams.get('sig') !== sig) {
        record({ at: new Date().toISOString(), key, outcome: 'refused_no_signature' });
        return send(res, 401, { error: 'invalid_signature' });
      }

      const fault = faults.get(key);
      if (fault === 'hang') { record({ at: new Date().toISOString(), key, outcome: 'hanging' }); return; }
      if (fault === 'slow') await new Promise(r => setTimeout(r, 3000));
      if (fault === 'error') {
        record({ at: new Date().toISOString(), key, outcome: 'fault_500' });
        return send(res, 500, { error: 'flow_failed', detail: 'injected fault' });
      }
      if (fault === 'notfound') {
        record({ at: new Date().toISOString(), key, outcome: 'fault_404' });
        return send(res, 404, { error: 'flow_not_found' });
      }

      let body = null;
      const isBytes = key === 'INTAKE_UPLOAD' || key === 'SCAN_UPLOAD';
      if (!isBytes) { try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { body = { raw: raw.toString('utf8') }; } }

      const entry = { at: new Date().toISOString(), key, outcome: 'ok', identity: body?._identity || null,
                      bytes: isBytes ? raw.length : undefined };

      /* ── intake destinations ── */
      if (key === 'INTAKE_SUBMISSION') {
        const rec = { ...body, receivedAt: body.receivedAt || new Date().toISOString(),
                      status: 'received', statusLabel: 'Received',
                      timeline: [{ at: new Date().toISOString(), status: 'received',
                                   label: 'Received by the registry', public: true, note: 'Logged at intake.' },
                                 { at: new Date().toISOString(), status: 'triage',
                                   label: 'Internal deliberation', public: false,
                                   note: 'INTERNAL — must never reach the submitter.' }] };
        store.submissions.set(rec.referenceId, rec);
        entry.referenceId = rec.referenceId;
        record(entry);
        return send(res, 200, { ok: true, stored: true, referenceId: rec.referenceId });
      }

      if (key === 'INTAKE_STATUS') {
        const rec = store.submissions.get(String(body?.referenceId || '').toUpperCase())
          || store.submissions.get(String(body?.referenceId || ''));
        entry.referenceId = body?.referenceId;
        entry.outcome = rec ? 'ok' : 'not_found';
        record(entry);
        // Deliberately answers on the reference ALONE, ignoring the email. The proxy
        // re-checks it independently — this is what makes that re-check demonstrable
        // rather than a claim in a comment.
        if (!rec) return send(res, 404, { error: 'not_found' });
        return send(res, 200, { record: rec });
      }

      if (key === 'INTAKE_SUPPORT') {
        store.supportCases.push({ ...body, at: entry.at });
        record(entry);
        return send(res, 200, { ok: true, caseRef: body?.caseRef });
      }

      if (isBytes) {
        const filename = decodeURIComponent(String(req.headers['x-dgo-filename'] || 'unnamed'));
        const reference = String(req.headers['x-dgo-reference'] || '');
        const declared = String(req.headers['x-dgo-sha256'] || '');
        const actual = crypto.createHash('sha256').update(raw).digest('hex');
        const doc = { reference, filename, bytes: raw, sha256: actual,
                      digestMatchesHeader: !declared || declared === actual,
                      channel: key === 'SCAN_UPLOAD' ? 'Registry' : 'Portal', at: entry.at };
        store.documents.push(doc);
        entry.referenceId = reference; entry.filename = filename;
        record(entry);
        return send(res, 200, { ok: true, stored: true,
          webUrl: `http://${host}:${server.address().port}/_control/state#${encodeURIComponent(filename)}` });
      }

      /* ── authenticated contracts ── */
      record(entry);
      const make = RESPONSES[key];
      if (!make) return send(res, 200, { ok: true, note: `no shaped response for ${key}` });
      return send(res, 200, make(body));
    });
  });

  return new Promise(resolve => {
    server.listen(port, host, () => {
      const p = server.address().port;
      resolve({
        port: p, host, signature: sig,
        url: `http://${host}:${p}`,
        endpointFor: key => `http://${host}:${p}/flows/${key}?sig=${sig}`,
        store, faults,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const be = await startBackend({ port: Number(process.env.PORT || 9102) });
  console.log(`systems of record  ${be.url}`);
  console.log(`  state            ${be.url}/_control/state`);
  console.log(`  example endpoint ${be.endpointFor('FETCH_ALL')}`);
}
