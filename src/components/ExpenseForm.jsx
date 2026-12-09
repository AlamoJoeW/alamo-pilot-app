/**
 * ExpenseForm.jsx
 * Pilots submit an expense (with a receipt photo) straight from the app. It writes to
 * the separate "Expense reports" Airtable base via /api/update-site (see api/_expenses.js).
 *
 * - Project / category options come from the server (api/_expenses.js) so there is one
 *   place to edit them.
 * - Shows the pilot's own unpaid expenses at the top to help avoid duplicates, and the
 *   server also warns if the same date + cost + vendor was already submitted.
 * - Paid / Not Authorized are never sent from here — office-only in Airtable.
 * - Needs a connection (no offline queue): a receipt photo isn't something to hold for later.
 */

import { useState, useEffect, useRef } from 'react'
import { fetchExpenses, submitExpense } from '../utils/api'
import { compressImage } from '../utils/imageCompress'
import { centralDateStr } from '../utils/centralTime'

const money = n => (typeof n === 'number' ? `$${n.toFixed(2)}` : '—')

function fmtDate(iso) {
  if (!iso) return ''
  const [y, m, d] = iso.split('-')
  return `${m}/${d}/${y}`
}

function emptyForm() {
  return { date: centralDateStr(), category: '', projects: [], vendor: '', what: '', cost: '', notes: '' }
}

export default function ExpenseForm({ onClose, isOnline = true, onAuthExpired }) {
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [projects, setProjects] = useState([])
  const [categories, setCategories] = useState([])
  const [outstanding, setOutstanding] = useState([])

  const [form, setForm] = useState(emptyForm)
  const [receipt, setReceipt] = useState(null) // { contentType, data, preview }
  const [receiptBusy, setReceiptBusy] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [dup, setDup] = useState(null)
  const [done, setDone] = useState(null) // { purchaserLinked }
  const fileRef = useRef(null)

  function handleErr(err, setter) {
    if (err.message === 'AUTH_EXPIRED') { onAuthExpired?.(); return }
    setter(err.message || 'Something went wrong')
  }

  useEffect(() => {
    if (!isOnline) { setLoading(false); return }
    let alive = true
    fetchExpenses()
      .then(d => {
        if (!alive) return
        setProjects(d.projects || [])
        setCategories(d.categories || [])
        setOutstanding(d.expenses || [])
      })
      .catch(err => alive && handleErr(err, setLoadError))
      .finally(() => alive && setLoading(false))
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => () => { if (receipt?.preview) URL.revokeObjectURL(receipt.preview) }, [receipt])

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))
  const toggleProject = p =>
    setForm(f => ({ ...f, projects: f.projects.includes(p) ? f.projects.filter(x => x !== p) : [...f.projects, p] }))

  async function pickReceipt(e) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setError('')
    setReceiptBusy(true)
    try {
      const { contentType, data } = await compressImage(file)
      setReceipt({ contentType, data, preview: URL.createObjectURL(file) })
    } catch (err) {
      setError(err.message || 'Could not read that photo')
    } finally {
      setReceiptBusy(false)
    }
  }

  function validate() {
    if (!form.date) return 'Enter the date of purchase'
    if (form.date > centralDateStr()) return "Date of purchase can't be in the future"
    if (!form.category) return 'Choose a category'
    if (!form.projects.length) return 'Choose at least one project'
    if (!form.vendor.trim()) return 'Enter the vendor / store'
    if (!form.what.trim()) return 'Describe what you bought'
    const cost = Number(form.cost)
    if (!form.cost || !Number.isFinite(cost) || cost <= 0) return 'Enter the cost'
    if (!receipt) return 'A receipt photo is required'
    return ''
  }

  async function send(allowDuplicate) {
    setSubmitting(true)
    setError('')
    try {
      const res = await submitExpense({
        ...form,
        cost: Number(form.cost),
        receipt: { contentType: receipt.contentType, data: receipt.data },
        allowDuplicate,
      })
      setOutstanding(list => [res.expense, ...list])
      setDup(null)
      setDone({ purchaserLinked: res.purchaserLinked })
      setForm(emptyForm())
      setReceipt(null)
    } catch (err) {
      if (err.code === 'DUPLICATE') setDup(err.duplicate || {})
      else handleErr(err, setError)
    } finally {
      setSubmitting(false)
    }
  }

  function handleSubmit(e) {
    e.preventDefault()
    const msg = validate()
    if (msg) { setError(msg); return }
    send(false)
  }

  const total = outstanding.reduce((s, x) => s + (typeof x.cost === 'number' ? x.cost : 0), 0)

  return (
    <div className="modal-overlay ex-overlay" onClick={onClose}>
      <div className="ex-sheet" onClick={e => e.stopPropagation()}>
        <div className="ex-head">
          <h2>Submit an Expense</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">✕</button>
        </div>

        {!isOnline ? (
          <p className="ex-note">You're offline. Expenses need a connection so the receipt can upload — try again when you have signal.</p>
        ) : loading ? (
          <p className="ex-note">Loading…</p>
        ) : loadError ? (
          <>
            <p className="ex-error">{loadError}</p>
            <button className="btn-secondary" onClick={onClose}>Close</button>
          </>
        ) : (
          <>
            <details className="ex-outstanding">
              <summary>
                Your unpaid expenses: {outstanding.length}{outstanding.length > 0 && ` · ${money(total)}`}
              </summary>
              {outstanding.length === 0 ? (
                <p className="ex-note">Nothing unpaid on file.</p>
              ) : (
                <ul>
                  {outstanding.map(x => (
                    <li key={x.id}>
                      <div className="ex-row-top">
                        <strong>{money(x.cost)}</strong>
                        <span>{fmtDate(x.date)}</span>
                      </div>
                      <div className="ex-row-sub">
                        {[x.vendor, x.category].filter(Boolean).join(' · ')}
                        {x.notAuthorized && <span className="ex-badge">Not authorized</span>}
                      </div>
                      {x.what && <div className="ex-row-what">{x.what}</div>}
                    </li>
                  ))}
                </ul>
              )}
              <p className="ex-hint">Check here before submitting so you don't send the same receipt twice.</p>
            </details>

            {done && (
              <div className="ex-success">
                ✓ Expense submitted.
                {!done.purchaserLinked && ' Heads up: your account isn\'t linked to the reimbursement list yet — let Joe know.'}
              </div>
            )}

            <form onSubmit={handleSubmit} className="ex-form">
              <div className="field-group">
                <label>Date of Purchase</label>
                <input type="date" value={form.date} max={centralDateStr()} onChange={e => set('date', e.target.value)} required />
              </div>

              <div className="field-group">
                <label>Category</label>
                <select value={form.category} onChange={e => set('category', e.target.value)} required>
                  <option value="">Choose…</option>
                  {categories.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>

              <div className="field-group">
                <label>Project</label>
                <div className="ex-chips">
                  {projects.map(p => (
                    <button
                      type="button"
                      key={p}
                      className={`ex-chip ${form.projects.includes(p) ? 'on' : ''}`}
                      onClick={() => toggleProject(p)}
                    >
                      {p}
                    </button>
                  ))}
                </div>
              </div>

              <div className="field-group">
                <label>Vendor / Store</label>
                <input type="text" value={form.vendor} onChange={e => set('vendor', e.target.value)} placeholder="e.g. Shell, Home Depot" required />
              </div>

              <div className="field-group">
                <label>What did you buy?</label>
                <textarea rows={2} value={form.what} onChange={e => set('what', e.target.value)} placeholder="e.g. Gas, 12 gallons" required />
              </div>

              <div className="field-group">
                <label>Cost</label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={form.cost}
                  onChange={e => set('cost', e.target.value.replace(/[^0-9.]/g, ''))}
                  placeholder="0.00"
                  required
                />
              </div>

              <div className="field-group">
                <label>Receipt (required)</label>
                <input ref={fileRef} type="file" accept="image/*" onChange={pickReceipt} style={{ display: 'none' }} />
                {receipt ? (
                  <div className="ex-receipt">
                    <img src={receipt.preview} alt="Receipt preview" />
                    <button type="button" className="btn-secondary" onClick={() => fileRef.current?.click()}>Retake / replace</button>
                  </div>
                ) : (
                  <button type="button" className="ex-receipt-btn" onClick={() => fileRef.current?.click()} disabled={receiptBusy}>
                    {receiptBusy ? 'Preparing photo…' : '📷 Add receipt photo'}
                  </button>
                )}
              </div>

              <div className="field-group">
                <label>Notes (optional)</label>
                <input type="text" value={form.notes} onChange={e => set('notes', e.target.value)} />
              </div>

              {dup && (
                <div className="ex-dup">
                  <p>
                    <strong>Possible duplicate.</strong> You already have an unpaid expense for {money(dup.cost)} at{' '}
                    {dup.vendor || 'this vendor'} on {fmtDate(dup.date)}.
                  </p>
                  <div className="ex-dup-btns">
                    <button type="button" className="btn-secondary" onClick={() => setDup(null)}>Cancel</button>
                    <button type="button" className="btn-primary" onClick={() => send(true)} disabled={submitting}>
                      {submitting ? 'Submitting…' : 'Submit anyway'}
                    </button>
                  </div>
                </div>
              )}

              {error && <p className="ex-error">{error}</p>}

              <button type="submit" className="btn-primary btn-full" disabled={submitting || receiptBusy || !!dup}>
                {submitting && !dup ? 'Submitting…' : 'Submit Expense'}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  )
}
