const { fsFetch } = require('../lib/firestore');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function setCors(res) {
  for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
}

const HOURS_COL = 'hoursLog';
// שעון רץ — מסמך אחד לכל עובדת. נשמר בשרת כדי שלא יאבד בסגירת האפליקציה או במעבר מכשיר
const TIMER_COL = 'activeTimers';
const MIN_TIMER_MS = 60000;
// שעון ששכחו לעצור: מעל הסף הזה אנחנו כבר לא מאמינים למדידה.
// בלי חסם, שעון שנשאר רץ מיום שישי עד ראשון נרשם כ-72 שעות עבודה.
const MAX_TIMER_MS = 12 * 3600000;

function fsStr(v) { return { stringValue: String(v) }; }
function fsInt(v) { return { integerValue: String(Number(v)) }; }

function israelDate(ms) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date(ms));
}

function docToHour(doc) {
  const f = doc.fields || {};
  return {
    id:           doc.name.split('/').pop(),
    clientId:     f.clientId?.stringValue     || '',
    clientName:   f.clientName?.stringValue   || '',
    minutes:      Number(f.minutes?.integerValue ?? f.minutes?.doubleValue ?? 0),
    date:         f.date?.stringValue         || '',
    note:         f.note?.stringValue         || '',
    employeeId:   f.employeeId?.stringValue   || '',
    employeeName: f.employeeName?.stringValue || '',
    createdAt:    f.createdAt?.stringValue    || '',
    startedAt:    f.startedAt?.stringValue    || '',
    endedAt:      f.endedAt?.stringValue      || '',
  };
}

function entryFields(e) {
  const fields = {
    clientId:     fsStr(e.clientId),
    clientName:   fsStr(e.clientName   || ''),
    minutes:      fsInt(e.minutes),
    date:         fsStr(e.date),
    employeeId:   fsStr(e.employeeId),
    employeeName: fsStr(e.employeeName || ''),
    createdAt:    fsStr(new Date().toISOString()),
  };
  if (e.note !== undefined) fields.note = fsStr(e.note);
  if (e.startedAt) fields.startedAt = fsStr(e.startedAt);
  if (e.endedAt)   fields.endedAt   = fsStr(e.endedAt);
  return fields;
}

async function fsError(resp) {
  const j = await resp.json().catch(() => ({}));
  return new Error(j.error?.message || `firestore error ${resp.status}`);
}

function timerPath(userId, employeeId) {
  return `/users/${userId}/${TIMER_COL}/${encodeURIComponent(String(employeeId).replace(/\//g, '_'))}`;
}

async function readTimer(userId, employeeId) {
  const resp = await fsFetch(timerPath(userId, employeeId));
  if (resp.status === 404) return null;
  if (!resp.ok) throw await fsError(resp);
  const f = (await resp.json()).fields || {};
  if (!f.startedAt?.stringValue) return null;
  return {
    clientId:     f.clientId?.stringValue     || '',
    clientName:   f.clientName?.stringValue   || '',
    employeeName: f.employeeName?.stringValue || '',
    startedAt:    f.startedAt.stringValue,
  };
}

// סוגר שעון רץ: שומר רשומת שעות (אם עברה לפחות דקה) ואז מוחק את השעון.
// אם השמירה נכשלת השעון נשאר, כך שהזמן לא אובד.
async function closeTimer(userId, employeeId, timer) {
  const startMs = Date.parse(timer.startedAt);
  const endMs = Date.now();
  const base = { clientId: timer.clientId, clientName: timer.clientName };
  let result;

  if (endMs - startMs < MIN_TIMER_MS) {
    result = { ...base, tooShort: true, seconds: Math.max(0, Math.round((endMs - startMs) / 1000)) };
  } else if (endMs - startMs > MAX_TIMER_MS) {
    // לא שומרים מדידה שכנראה שגויה — עדיף לבקש מהעובדת את השעות בפועל
    result = { ...base, tooLong: true, startedAt: timer.startedAt,
               hours: Math.round((endMs - startMs) / 360000) / 10 };
  } else {
    const minutes = Math.round((endMs - startMs) / 60000);
    // מזהה קבוע לפי זמן ההתחלה — לחיצה חוזרת לא תיצור רשומה כפולה
    const id = `t${startMs}_${Buffer.from(String(employeeId)).toString('hex').slice(0, 40)}`;
    const resp = await fsFetch(`/users/${userId}/${HOURS_COL}?documentId=${id}`, {
      method: 'POST',
      body: JSON.stringify({ fields: entryFields({
        ...base, minutes, date: israelDate(startMs), employeeId, employeeName: timer.employeeName,
        startedAt: timer.startedAt, endedAt: new Date(endMs).toISOString(),
      }) }),
    });
    if (!resp.ok && resp.status !== 409) throw await fsError(resp);
    result = { ...base, id, minutes };
  }

  const del = await fsFetch(timerPath(userId, employeeId), { method: 'DELETE' });
  if (!del.ok) throw await fsError(del);
  return result;
}

async function startTimer(body, res) {
  const { userId, employeeId, employeeName, clientId, clientName, startedAt } = body;
  if (!userId || !employeeId || !clientId) {
    return res.status(400).json({ error: 'userId, employeeId, clientId required' });
  }
  const current = await readTimer(userId, employeeId);
  if (current && current.clientId === clientId) return res.status(200).json({ ok: true, active: current });
  const closed = current ? await closeTimer(userId, employeeId, current) : null;

  // startedAt מהלקוח מתקבל רק להעברת שעון ישן שנשמר בדפדפן (עד 7 ימים אחורה)
  const now = Date.now();
  const asked = Date.parse(startedAt || '');
  const startMs = asked && asked <= now && asked > now - 7 * 86400000 ? asked : now;
  const active = {
    clientId, clientName: clientName || '', employeeName: employeeName || '',
    startedAt: new Date(startMs).toISOString(),
  };
  const resp = await fsFetch(timerPath(userId, employeeId), {
    method: 'PATCH',
    body: JSON.stringify({ fields: {
      clientId: fsStr(active.clientId), clientName: fsStr(active.clientName),
      employeeId: fsStr(employeeId), employeeName: fsStr(active.employeeName),
      startedAt: fsStr(active.startedAt),
    } }),
  });
  if (!resp.ok) throw await fsError(resp);
  return res.status(200).json({ ok: true, active, closed });
}

async function stopTimer(body, res) {
  const { userId, employeeId } = body;
  if (!userId || !employeeId) return res.status(400).json({ error: 'userId, employeeId required' });
  const current = await readTimer(userId, employeeId);
  if (!current) return res.status(200).json({ ok: true, none: true });
  return res.status(200).json({ ok: true, ...(await closeTimer(userId, employeeId, current)) });
}

function validMinutes(m) {
  const n = Number(m);
  return Number.isInteger(n) && n > 0 && n <= 1440;
}

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    // GET ?userId=xxx&employeeId=zzz&active=1  — השעון הרץ של העובדת
    // GET ?userId=xxx[&from=YYYY-MM-DD][&to=YYYY-MM-DD][&clientId=yyy][&employeeId=zzz]
    if (req.method === 'GET') {
      const { userId, from, to, clientId, employeeId, active } = req.query;
      if (!userId) return res.status(400).json({ error: 'userId required' });

      if (active) {
        if (!employeeId) return res.status(400).json({ error: 'employeeId required' });
        return res.status(200).json({ active: await readTimer(userId, employeeId) });
      }

      // רק סינון תאריכים בשאילתה (אינדקס חד-שדה אוטומטי); שאר הסינון בקוד — בלי אינדקס מורכב
      const filters = [];
      if (from)
        filters.push({ fieldFilter: { field: { fieldPath: 'date' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: from } } });
      if (to)
        filters.push({ fieldFilter: { field: { fieldPath: 'date' }, op: 'LESS_THAN_OR_EQUAL',    value: { stringValue: to }   } });

      const where = filters.length === 0
        ? undefined
        : filters.length === 1
          ? filters[0]
          : { compositeFilter: { op: 'AND', filters } };

      const structuredQuery = { from: [{ collectionId: HOURS_COL }] };
      if (where) structuredQuery.where = where;

      const resp = await fsFetch(`/users/${userId}:runQuery`, {
        method: 'POST',
        body: JSON.stringify({ structuredQuery }),
      });
      const rows = await resp.json();
      if (!Array.isArray(rows) || (rows[0] && rows[0].error)) {
        return res.status(502).json({ error: (rows[0] && rows[0].error && rows[0].error.message) || (rows && rows.error && rows.error.message) || 'firestore error' });
      }
      const hours = rows.filter(r => r.document).map(r => docToHour(r.document))
        .filter(h => (!clientId || h.clientId === clientId) && (!employeeId || h.employeeId === employeeId));

      const summary = { totalMinutes: 0, byClient: {}, byEmployee: {} };
      for (const h of hours) {
        summary.totalMinutes += h.minutes;
        summary.byClient[h.clientName]     = (summary.byClient[h.clientName]     || 0) + h.minutes;
        summary.byEmployee[h.employeeName] = (summary.byEmployee[h.employeeName] || 0) + h.minutes;
      }

      return res.status(200).json({ hours, summary });
    }

    // POST { action:'start'|'stop', ... }  — שעון
    // POST { userId, clientId, clientName, minutes, date, note?, employeeId, employeeName, startedAt?, endedAt? } — הזנה ידנית
    if (req.method === 'POST') {
      const body = req.body || {};
      if (body.action === 'start') return await startTimer(body, res);
      if (body.action === 'stop')  return await stopTimer(body, res);

      const { userId, clientId, date, employeeId, minutes } = body;
      if (!userId || !clientId || !date || !employeeId || !validMinutes(minutes)) {
        return res.status(400).json({ error: 'userId, clientId, minutes (1-1440), date, employeeId required' });
      }

      const resp = await fsFetch(`/users/${userId}/${HOURS_COL}`, {
        method: 'POST',
        body: JSON.stringify({ fields: entryFields(body) }),
      });
      if (!resp.ok) throw await fsError(resp);
      const doc = await resp.json();
      return res.status(200).json({ ok: true, id: doc.name.split('/').pop() });
    }

    // PATCH { userId, id, clientId, clientName, date, minutes, startedAt, endedAt, note } — תיקון רשומה
    if (req.method === 'PATCH') {
      const body = req.body || {};
      const { userId, id, clientId, date, minutes } = body;
      if (!userId || !id || !clientId || !date || !validMinutes(minutes)) {
        return res.status(400).json({ error: 'userId, id, clientId, date, minutes (1-1440) required' });
      }
      const fields = {
        clientId:   fsStr(clientId),
        clientName: fsStr(body.clientName || ''),
        date:       fsStr(date),
        minutes:    fsInt(minutes),
        startedAt:  fsStr(body.startedAt || ''),
        endedAt:    fsStr(body.endedAt || ''),
        note:       fsStr(body.note || ''),
      };
      const mask = Object.keys(fields).map(k => 'updateMask.fieldPaths=' + k).join('&');
      const resp = await fsFetch(`/users/${userId}/${HOURS_COL}/${encodeURIComponent(id)}?${mask}&currentDocument.exists=true`, {
        method: 'PATCH',
        body: JSON.stringify({ fields }),
      });
      if (!resp.ok) throw await fsError(resp);
      return res.status(200).json({ ok: true });
    }

    // DELETE ?userId=xxx&id=yyy
    if (req.method === 'DELETE') {
      const { userId, id } = req.query;
      if (!userId || !id) return res.status(400).json({ error: 'userId and id required' });

      const docPath = `/users/${userId}/${HOURS_COL}/${id}`;
      const getResp = await fsFetch(docPath);
      if (!getResp.ok) return res.status(404).json({ error: 'not found' });

      const delResp = await fsFetch(docPath, { method: 'DELETE' });
      if (!delResp.ok) throw await fsError(delResp);
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ error: 'method not allowed' });
  } catch (e) {
    console.error('[hours]', e);
    return res.status(500).json({ error: e.message });
  }
};
