// Pilot expense submissions -> the separate "💰 Expense reports" Airtable base.
//
// This file starts with an underscore so Vercel does NOT count it as a serverless
// function (the project is on the Hobby plan, capped at 12). It is called from
// api/update-site.js, which already does JWT auth and has a 4 MB body limit.
//
// Request shapes (POST /api/update-site):
//   { expenseAction: 'list' }
//       -> { projects, categories, expenses: [...pilot's unpaid expenses...] }
//   { expenseAction: 'submit', expense: { date, category, projects[], vendor, what,
//                                         cost, notes, receipt: {contentType,data},
//                                         allowDuplicate } }
//       -> { success: true, expense, purchaserLinked }   (409 + code 'DUPLICATE' if it
//          looks like one the pilot already submitted and allowDuplicate isn't set)

import { API_KEY, centralDateStr } from './_airtable.js'

const EXP_BASE = process.env.EXPENSE_BASE || 'appRMa9qZYyufo9je'
const EXP_KEY = process.env.EXPENSE_API_KEY || API_KEY

// ── Options shown in the app form ────────────────────────────────────────────
// TO ADD A PROJECT: add its name here EXACTLY as it is spelled in the Expenses
// table's "Project" multi-select in Airtable, then redeploy. (Names that don't
// exist in Airtable are rejected rather than silently creating a new option.)
export const EXPENSE_PROJECTS = ['Testing and Training', 'Travel', 'Verizon vHive']

// Must match the "Category" single-select in Airtable.
export const EXPENSE_CATEGORIES = ['Supplies', 'Services', 'Hotel', 'Rental Car', 'Fuel', 'Air Line Travel Expense', 'Other']

// How far back the pilot's "unpaid expenses" list looks (by Date Submitted).
const OUTSTANDING_DAYS = 120

const T = {
  EXPENSES: 'tbl529K7nkbxLokVU',
  EMPLOYEES: 'tblAf0NlssmX8RNtd',
  ACTIVE_PILOTS: 'tbl2U74AUL1Tb64gj',
}
const F = {
  // Expenses
  PURCHASERS: 'fldLjHRK7VVz6cUS6', // link -> Employees (reimbursement checks + rollups run off this)
  NAME: 'fldmtpqUZJW92l1bK',       // link -> Active Pilots
  DATE: 'fldSOEAuwiyGplwIt',
  CATEGORY: 'fldqF3CS5OhV569WQ',
  PROJECT: 'flduZV0tBwLGcnFnP',    // multi-select
  WHAT: 'fldnYoBk1PzBs0VJq',       // "What did you buy?"
  COST: 'fldbnu6r8UCnRN1e6',
  PAID: 'flduqlltfrUcXZmEO',
  NOT_AUTH: 'fldK4GlroSJjDkjQf',
  SUBMITTED: 'fld5GoKRkyThr76fe',  // createdTime
  RECEIPT: 'fldB02le4cXUZVIFg',
  NOTES: 'fldIFix8B8fyXSe6C',
  VENDOR: 'fldnCRlc9WYVf8fdy',
  // Active Pilots
  AP_NAME: 'fldxBlnZBS9EV5M4F',
  AP_EMAIL: 'fldFuD2GLSEh60roC',
  AP_EMPLOYEES: 'fldTPEAxlDq5UPQSJ',
  // Employees
  EMP_NAME: 'fldBWF5GFyLODcEdo',
}

const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp']
const MAX_BASE64_CHARS = 3_600_000 // ~2.7 MB of image data (same limit as note attachments)

// ── Airtable helpers (this base, not the Flight Ops base) ────────────────────
const esc = s => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')

async function exFetch(path, init = {}) {
  const res = await fetch(`https://api.airtable.com/v0/${EXP_BASE}/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${EXP_KEY}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  })
  if (!res.ok) throw new Error(`Airtable error ${res.status}: ${await res.text()}`)
  return res.json()
}

async function exGetAll(table, { filter, fields = [], sort } = {}) {
  const out = []
  let offset = null
  do {
    const qs = new URLSearchParams()
    qs.set('returnFieldsByFieldId', 'true')
    qs.set('pageSize', '100')
    if (filter) qs.set('filterByFormula', filter)
    fields.forEach(f => qs.append('fields[]', f))
    if (sort) { qs.set('sort[0][field]', sort.field); qs.set('sort[0][direction]', sort.direction || 'desc') }
    if (offset) qs.set('offset', offset)
    const data = await exFetch(`${table}?${qs}`)
    out.push(...data.records)
    offset = data.offset || null
  } while (offset)
  return out
}

// ── Pilot / purchaser resolution ─────────────────────────────────────────────
// The app logs pilots in against the Flight Ops Pilots table; the Expense reports
// base keeps its own Active Pilots table (synced from that view). Match on email.
async function findActivePilot(email) {
  if (!email) return null
  const recs = await exGetAll(T.ACTIVE_PILOTS, {
    filter: `LOWER({${F.AP_EMAIL}})="${esc(String(email).trim().toLowerCase())}"`,
    fields: [F.AP_NAME, F.AP_EMAIL, F.AP_EMPLOYEES],
  })
  const r = recs[0]
  if (!r) return null
  return {
    id: r.id,
    name: String(r.fields[F.AP_NAME] || '').trim(),
    employeeIds: r.fields[F.AP_EMPLOYEES] || [],
  }
}

// "Purchasers" is a link to the Employees table, which has duplicate/variant
// records for several pilots (e.g. "Chris", "Christopher Suehs", "Chris Suehs").
// The Employee ID formula and reimbursement rollups key off the FULL-name record,
// so prefer an Employees record whose name exactly equals the pilot's full name:
//   1. one of the employees already linked on the pilot's Active Pilots record
//   2. any Employees record with that exact name
//   3. otherwise the first linked employee, else nothing (expense is still saved
//      with the pilot's Name link; Joe can attach a purchaser in Airtable)
async function resolvePurchaserId(pilot) {
  const want = pilot.name.toLowerCase()
  if (pilot.employeeIds.length) {
    const ors = pilot.employeeIds.map(id => `RECORD_ID()="${id}"`).join(',')
    const linked = await exGetAll(T.EMPLOYEES, { filter: `OR(${ors})`, fields: [F.EMP_NAME] })
    const hit = linked.find(r => String(r.fields[F.EMP_NAME] || '').trim().toLowerCase() === want)
    if (hit) return hit.id
  }
  if (want) {
    const byName = await exGetAll(T.EMPLOYEES, {
      filter: `LOWER(TRIM({${F.EMP_NAME}}))="${esc(want)}"`,
      fields: [F.EMP_NAME],
    })
    if (byName[0]) return byName[0].id
  }
  return pilot.employeeIds[0] || null
}

// ── Unpaid expenses for this pilot ───────────────────────────────────────────
async function fetchPilotOutstanding(pilot) {
  const recs = await exGetAll(T.EXPENSES, {
    filter: `AND(NOT({${F.PAID}}), IS_AFTER({${F.SUBMITTED}}, DATEADD(TODAY(), -${OUTSTANDING_DAYS}, 'days')))`,
    fields: [F.NAME, F.PURCHASERS, F.DATE, F.CATEGORY, F.VENDOR, F.WHAT, F.COST, F.NOT_AUTH, F.SUBMITTED],
    sort: { field: F.SUBMITTED, direction: 'desc' },
  })
  const mine = new Set(pilot.employeeIds)
  return recs
    .filter(r => {
      const names = r.fields[F.NAME] || []
      const purchasers = r.fields[F.PURCHASERS] || []
      return names.includes(pilot.id) || purchasers.some(id => mine.has(id))
    })
    .map(r => ({
      id: r.id,
      date: r.fields[F.DATE] || '',
      category: r.fields[F.CATEGORY]?.name || r.fields[F.CATEGORY] || '',
      vendor: r.fields[F.VENDOR] || '',
      what: r.fields[F.WHAT] || '',
      cost: typeof r.fields[F.COST] === 'number' ? r.fields[F.COST] : null,
      notAuthorized: !!r.fields[F.NOT_AUTH],
      submittedAt: r.fields[F.SUBMITTED] || '',
    }))
}

const sameCost = (a, b) => a != null && b != null && Math.abs(a - b) < 0.005

// ── Handler ──────────────────────────────────────────────────────────────────
export async function handleExpense(req, res, pilotToken) {
  const { expenseAction, expense } = req.body || {}
  try {
    const pilot = await findActivePilot(pilotToken.email)
    if (!pilot) {
      return res.status(403).json({
        error: "Your account isn't set up for expense reports yet. Let Joe know so he can add you.",
      })
    }

    if (expenseAction === 'list') {
      return res.json({
        projects: EXPENSE_PROJECTS,
        categories: EXPENSE_CATEGORIES,
        expenses: await fetchPilotOutstanding(pilot),
      })
    }

    if (expenseAction !== 'submit') return res.status(400).json({ error: 'Unknown expense action' })

    // ── Validate ──
    const e = expense || {}
    const date = String(e.date || '')
    const category = String(e.category || '')
    const projects = Array.isArray(e.projects) ? e.projects.map(String) : []
    const vendor = String(e.vendor || '').trim()
    const what = String(e.what || '').trim()
    const notes = String(e.notes || '').trim()
    const cost = Math.round(Number(e.cost) * 100) / 100
    const { contentType, data } = e.receipt || {}

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Enter the date of purchase' })
    if (date > centralDateStr()) return res.status(400).json({ error: "Date of purchase can't be in the future" })
    if (!EXPENSE_CATEGORIES.includes(category)) return res.status(400).json({ error: 'Choose a category' })
    if (!projects.length || !projects.every(p => EXPENSE_PROJECTS.includes(p))) {
      return res.status(400).json({ error: 'Choose at least one project' })
    }
    if (!vendor) return res.status(400).json({ error: 'Enter the vendor / store' })
    if (!what) return res.status(400).json({ error: 'Describe what you bought' })
    if (!Number.isFinite(cost) || cost <= 0 || cost >= 100000) return res.status(400).json({ error: 'Enter the cost' })
    if (!ALLOWED_IMAGE_TYPES.includes(contentType) || typeof data !== 'string' || !data) {
      return res.status(400).json({ error: 'A receipt photo is required' })
    }
    if (data.length > MAX_BASE64_CHARS) return res.status(413).json({ error: 'Receipt image is too large — try again' })

    // ── Duplicate guard: same date + cost + vendor already unpaid for this pilot ──
    if (!e.allowDuplicate) {
      const existing = await fetchPilotOutstanding(pilot)
      const dup = existing.find(x =>
        x.date === date && sameCost(x.cost, cost) &&
        String(x.vendor).trim().toLowerCase() === vendor.toLowerCase())
      if (dup) return res.status(409).json({ code: 'DUPLICATE', error: 'This looks like an expense you already submitted.', duplicate: dup })
    }

    // ── Create the record ──
    const purchaserId = await resolvePurchaserId(pilot)
    const fields = {
      [F.DATE]: date,
      [F.CATEGORY]: category,
      [F.PROJECT]: projects,
      [F.VENDOR]: vendor,
      [F.WHAT]: what,
      [F.COST]: cost,
      [F.NAME]: [pilot.id],
    }
    if (notes) fields[F.NOTES] = notes
    if (purchaserId) fields[F.PURCHASERS] = [purchaserId]

    const created = await exFetch(T.EXPENSES, { method: 'POST', body: JSON.stringify({ fields }) })

    // ── Attach the receipt (required). If it fails, remove the record so there's no
    //    receipt-less expense sitting in Airtable, and let the pilot retry. ──
    try {
      const ext = contentType === 'image/png' ? 'png' : contentType === 'image/webp' ? 'webp' : 'jpg'
      const who = String(pilotToken.firstName || pilot.name.split(' ')[0] || 'pilot').replace(/[^A-Za-z0-9]/g, '')
      const up = await fetch(`https://content.airtable.com/v0/${EXP_BASE}/${created.id}/${F.RECEIPT}/uploadAttachment`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${EXP_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentType, file: data, filename: `receipt-${who}-${date}.${ext}` }),
      })
      if (!up.ok) throw new Error(`Receipt upload failed ${up.status}: ${await up.text()}`)
    } catch (err) {
      console.error('expense receipt error:', err)
      await exFetch(`${T.EXPENSES}/${created.id}`, { method: 'DELETE' }).catch(e2 => console.error('expense cleanup failed:', e2))
      return res.status(502).json({ error: "Couldn't upload the receipt, so nothing was saved. Please try again." })
    }

    return res.json({
      success: true,
      purchaserLinked: !!purchaserId,
      expense: { id: created.id, date, category, vendor, what, cost, notAuthorized: false },
    })
  } catch (err) {
    console.error('expense error:', err)
    return res.status(500).json({ error: 'Something went wrong saving your expense. Please try again.' })
  }
}
