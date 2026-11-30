import { useCallback, useEffect, useState } from 'react'
import './App.css'
import { useAuth } from './auth/useAuth'
import { StatusBanner } from './components/StatusBanner'
import { extractTextItems, groupRows } from './pdf/extract'
import { parseDocDate, parseLabResults, type LabResult } from './labs/parseRows'
import { cleanupUnparsedRows } from './labs/nanoCleanup'
import { LabResultsTable } from './labs/LabResultsTable'
import { isOnDeviceAvailable } from './ai/hybrid'
import { detectRedactions, approveRedactions, type ApprovedRedaction } from './redact/pipeline'
import { RedactionReview } from './redact/RedactionReview'
import { saveTokenMap } from './redact/tokenStore'
import type { RedactionSpan } from './redact/types'
import type { OcrRow } from './ocr/extract'
import { Onboarding, DisclaimerFooter, EmptyState } from './components/Onboarding'
import { createEmbedder, type Embedder } from './retrieval/embedder'
import { buildIndex } from './retrieval/indexer'
import { chunkLines, type Chunk } from './retrieval/chunk'
import { IntelligencePanel } from './intelligence/IntelligencePanel'
import { loadRouterConfig, ROUTER_DEFAULTS, type RouterConfig } from './ai/routerConfig'
import { askHybrid, type AskOutcome, type AskScopeDoc } from './ai/hybridAsk'
import { listApprovedDocs, saveApprovedDoc, type StoredDoc } from './sync/docStore'
import { TrendsPanel } from './sync/TrendsPanel'
import {
  createAppScanQueue,
  requestScanPermissions,
  rowsToLabResults,
  rowsToText,
  type ScanQueue,
} from './ocr/scanFlow'
import { ScanPanel } from './ocr/ScanPanel'

/**
 * The transformers.js worker spawns on first use; keep one instance for the
 * whole session (module-level, not per render). Same for the scan queue.
 */
let sessionEmbedder: Embedder | null = null
function getEmbedder(): Embedder {
  sessionEmbedder ??= createEmbedder()
  return sessionEmbedder
}

let appScanQueue: ScanQueue | null = null
function getScanQueue(): ScanQueue {
  appScanQueue ??= createAppScanQueue()
  return appScanQueue
}

function App() {
  const { loading } = useAuth()
  const [results, setResults] = useState<LabResult[]>([])
  const [docDate, setDocDate] = useState<string | null>(null)
  const [docId, setDocId] = useState<string | null>(null)
  const [docLabel, setDocLabel] = useState<string | null>(null)
  const [docText, setDocText] = useState<string | null>(null)
  const [spans, setSpans] = useState<RedactionSpan[]>([])
  const [removedIds, setRemovedIds] = useState<ReadonlySet<string>>(new Set())
  const [customSpans, setCustomSpans] = useState<RedactionSpan[]>([])
  const [approved, setApproved] = useState<ApprovedRedaction | null>(null)
  const [approving, setApproving] = useState(false)
  const [approveError, setApproveError] = useState<string | null>(null)
  const [nanoNote, setNanoNote] = useState<string | null>(null)
  const [cleanupNote, setCleanupNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [parsing, setParsing] = useState(false)

  // On-device capability + router config.
  const [onDeviceAvailable, setOnDeviceAvailable] = useState<boolean | null>(null)
  const [config, setConfig] = useState<RouterConfig>(ROUTER_DEFAULTS)

  // Local document registry. (Cloud sync is intentionally absent from this
  // build — everything stays on-device.)
  const [docs, setDocs] = useState<StoredDoc[]>([])
  // Which registered docs search/trends should use; null = all.
  const [selectedDocIds, setSelectedDocIds] = useState<Set<string> | null>(null)

  // Retrieval index is owned by RetrievalSection (built per approved doc).

  // Last answer info for the banner.
  const [lastRun, setLastRun] = useState<{
    target: 'device' | 'cloud'
    cloudPreview?: string
  } | null>(null)

  // Photo scanning (feature 08).
  const [scanning, setScanning] = useState<string | null>(null)

  const refreshDocs = useCallback(async () => {
    setDocs(await listApprovedDocs())
  }, [])

  useEffect(() => {
    // Kick startup loads off after the render commits (queueMicrotask keeps
    // the setState calls out of the synchronous effect body).
    queueMicrotask(() => {
      void refreshDocs()
      void isOnDeviceAvailable()
        .then(setOnDeviceAvailable)
        .catch(() => setOnDeviceAvailable(false))
      void loadRouterConfig().then(setConfig)
    })
  }, [refreshDocs])

  const onRan = useCallback(
    (info: { target: 'device' | 'cloud'; cloudPreview?: string }) => {
      setLastRun({ target: info.target, cloudPreview: info.cloudPreview })
    },
    [],
  )

  /**
   * Hybrid ask: retrieval across ALL approved docs, routing, quality gate,
   * escalation, and local rehydration (see src/ai/hybridAsk.ts).
   */
  const ask = useCallback(
    async (question: string): Promise<AskOutcome> => {
      const inScopeDocs = docs.filter(
        (doc) => selectedDocIds === null || selectedDocIds.has(doc.docId),
      )
      let scope: AskScopeDoc[] = inScopeDocs.map((doc) => ({
        docId: doc.docId,
        docDate: doc.docDate,
        redactedText: doc.redactedText,
        labResults: doc.labResults,
      }))
      if (scope.length === 0 && approved !== null && docId !== null) {
        scope = [
          {
            docId,
            docDate,
            redactedText: approved.redacted.text,
            labResults: results,
          },
        ]
      }
      return askHybrid({
        question,
        scope,
        config,
        online: navigator.onLine,
        onDeviceAvailable: onDeviceAvailable ?? true,
        embedder: getEmbedder(),
      })
    },
    [docs, selectedDocIds, approved, docId, docDate, results, config, onDeviceAvailable],
  )

  // --- Conditional rendering starts here (all hooks above) ---

  if (loading) {
    return (
      <main>
        <h1>SafeDocs</h1>
        <p role="status">Loading…</p>
      </main>
    )
  }

  const scopedDocs = docs.filter(
    (doc) => selectedDocIds === null || selectedDocIds.has(doc.docId),
  )
  const trendRows = scopedDocs.flatMap((doc) =>
    doc.labResults.map((result) => ({ result, docId: doc.docId, docDate: doc.docDate })),
  )

  async function onFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    if (!file) return
    // Photo path: on-device OCR queue (never the cloud). PDF path: local
    // pdf.js extraction.
    if (file.type.startsWith('image/')) {
      setError(null)
      setParsing(false)
      void requestScanPermissions()
      getScanQueue().enqueue(file, file.name)
      setScanning(file.name)
      return
    }
    setError(null)
    setParsing(true)
    setApproved(null)
    try {
      const items = await extractTextItems(await file.arrayBuffer())
      const grouped = groupRows(items)
      const text = grouped.map((row) => row.map((c) => c.text).join(' ')).join('\n')
      const id = `${file.name}::${file.size}`

      // On-device availability gates redaction layer 2 and lab-row cleanup.
      let useNano = false
      try {
        useNano = await isOnDeviceAvailable()
      } catch {
        useNano = false
      }
      setOnDeviceAvailable(useNano)

      const parsed = parseLabResults(grouped)
      // Rescue rows the deterministic parser skipped using on-device cleanup
      // (familiar layouts skip this entirely — cleanup no-ops then).
      let recovered: LabResult[] = []
      try {
        const { results: cleaned, discarded } = await cleanupUnparsedRows(grouped)
        recovered = cleaned
        setCleanupNote(
          cleaned.length > 0
            ? `On-device cleanup recovered ${cleaned.length} additional row${cleaned.length === 1 ? '' : 's'} (${discarded} discarded as unreadable) — check them in the table below.`
            : null,
        )
      } catch {
        setCleanupNote(null) // cleanup is best-effort; parsed results still stand
      }
      setResults([...parsed, ...recovered])
      setDocDate(parseDocDate(grouped))
      setDocText(text)
      setDocId(id)
      setDocLabel(file.name)
      setRemovedIds(new Set())
      setCustomSpans([])

      setNanoNote(
        useNano
          ? null
          : 'On-device AI is unavailable, so person names are not auto-detected. ' +
              'Redact them by selecting the text below.',
      )

      const detected = await detectRedactions(text, { useNano })
      setSpans(detected)
    } catch (err) {
      setResults([])
      setDocDate(null)
      setDocText(null)
      setDocId(null)
      setDocLabel(null)
      setSpans([])
      setCleanupNote(null)
      setError(err instanceof Error ? err.message : 'Failed to read PDF')
    } finally {
      setParsing(false)
    }
  }

  function toggleSpan(spanId: string) {
    setRemovedIds((prev) => {
      const next = new Set(prev)
      if (next.has(spanId)) next.delete(spanId)
      else next.add(spanId)
      return next
    })
  }

  function toggleDoc(docId: string) {
    setSelectedDocIds((prev) => {
      const base = prev ?? new Set(docs.map((d) => d.docId))
      const next = new Set(base)
      if (next.has(docId)) next.delete(docId)
      else next.add(docId)
      return next.size === docs.length ? null : next // all → treat as "all"
    })
  }

  function addCustomSpan(start: number, end: number) {
    const id = `c${customSpans.length}`
    setCustomSpans((prev) => [...prev, { id, start, end, type: 'CUSTOM' }])
  }

  /** Feed confirmed OCR rows into the normal redaction flow as a new doc. */
  async function onScanConfirm(rows: OcrRow[], label: string): Promise<void> {
    const id = `${label}::${Date.now()}`
    const text = rowsToText(rows)
    const labResults = rowsToLabResults(rows)
    setScanning(null)
    setDocId(id)
    setDocLabel(label)
    setDocDate(null)
    setDocText(text)
    setResults(labResults)
    setRemovedIds(new Set())
    setCustomSpans([])
    setApproved(null)
    // Redaction for the scanned page (Nano names layer when available).
    let useNano = false
    try {
      useNano = await isOnDeviceAvailable()
    } catch {
      useNano = false
    }
    const detected = await detectRedactions(text, { useNano })
    setSpans(detected)
  }

  async function onApprove() {
    if (docText === null || docId === null || docLabel === null) {
      setApproveError('Nothing to approve yet — load a document first.')
      return
    }
    if (approving) return
    setApproving(true)
    setApproveError(null)
    try {
      const all = [...spans, ...customSpans]
      const approvedRedaction = approveRedactions(
        docText,
        docId,
        all,
        new Set(all.map((s) => s.id).filter((id) => !removedIds.has(id))),
      )
      // Token map + document stay on this device (IndexedDB). Nothing is
      // sent anywhere unless the user opted into sync.
      await saveTokenMap(docId, approvedRedaction.tokenMap)
      await saveApprovedDoc({
        docId,
        label: docLabel,
        docDate,
        redactedText: approvedRedaction.redacted.text,
        labResults: results,
      })
      await refreshDocs()
      // Auto-select the freshly approved document for search/trends.
      if (docId !== null) {
        setSelectedDocIds((prev) => {
          if (prev === null) return null // all already in scope
          return new Set([...prev, docId])
        })
      }
      setApproved(approvedRedaction)
    } catch (err) {
      setApproveError(
        `Could not save the approval: ${err instanceof Error ? err.message : 'unknown error'}`,
      )
    } finally {
      setApproving(false)
    }
  }

  return (
    <>
      <StatusBanner
        inference={lastRun?.target}
        onDeviceAvailable={onDeviceAvailable}
        cloudPreview={lastRun?.cloudPreview}
      />
      <main>
        <h1>SafeDocs</h1>
        <p>
          Privacy-first: your PDF is parsed locally, and anything that may
          contain personal information runs only on Chrome&apos;s on-device
          model. Cloud answers use approved redacted text only.
        </p>
        <p>
          <strong>Local-only:</strong> everything is processed and stored on
          this computer — no account needed.
        </p>

        <Onboarding />

        <label>
          <p>Choose a medical record PDF or a photo of one:</p>
          <input
            type="file"
            accept="application/pdf,image/*"
            onChange={onFileChange}
          />
        </label>

        {parsing && <p role="status">Reading document locally…</p>}
        {error && <p role="alert">{error}</p>}
        {cleanupNote && <p role="status">{cleanupNote}</p>}

        {scanning !== null && (
          <ScanPanel
            queue={getScanQueue()}
            pendingLabel={scanning}
            onConfirm={(rows, label) => void onScanConfirm(rows, label)}
            onCancel={() => setScanning(null)}
          />
        )}

        {docs.length > 0 && (
          <section aria-labelledby="docs-heading" className="intel-panel">
            <h3 id="docs-heading">
              Documents on this device ({scopedDocs.length} of {docs.length} in
              scope)
            </h3>
            <p className="review-hint">
              Pick which ones search and trends should use.
            </p>
            <ul className="doc-pick-list">
              {docs.map((doc) => (
                <li key={doc.docId}>
                  <label className="doc-pick">
                    <input
                      type="checkbox"
                      checked={selectedDocIds === null || selectedDocIds.has(doc.docId)}
                      onChange={() => toggleDoc(doc.docId)}
                      aria-label={`Include ${doc.label} in search and trends`}
                    />
                    {doc.label}
                    {doc.docDate && <span className="review-hint"> — collected {doc.docDate}</span>}
                  </label>
                </li>
              ))}
            </ul>
          </section>
        )}

        {docId === null && !parsing && <EmptyState />}

        {docId !== null && !parsing && (
          <>
            <p>
              <strong>{docLabel ?? docId.split('::')[0]}</strong>
              {docDate && <> — collected {docDate}</>} — {results.length} lab
              values parsed
            </p>

            <LabResultsTable results={results} />

            {nanoNote && <p role="status">{nanoNote}</p>}

            {approved ? (
              <>
                <section aria-labelledby="approved-heading" className="approved-box">
                  <h3 id="approved-heading">Redactions approved ✓</h3>
                  <p role="status">
                    The token map and document are stored only on this device.
                  </p>
                  {approved.tokenMap.length > 0 ? (
                    <div>
                      <h4>What was redacted ({approved.tokenMap.length})</h4>
                      <ul className="redacted-list">
                        {approved.tokenMap.map((entry) => (
                          <li key={entry.token}>
                            <code>{entry.token}</code> — {entry.type}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : (
                    <p className="review-hint">No redactions were kept — the full text would be shared.</p>
                  )}
                  <details>
                    <summary>
                      See exactly what the cloud is allowed to receive (redacted text)
                    </summary>
                    <pre className="redacted-preview">{approved.redacted.text}</pre>
                  </details>
                  <p>
                    <button type="button" onClick={() => setApproved(null)}>
                      Retry redaction
                    </button>
                  </p>
                  <p className="review-hint">
                    Optional cloud sync is not part of this demo — your data
                    never leaves this device.
                  </p>
                </section>

                <RetrievalSection
                  key={approved.redacted.docId}
                  docId={approved.redacted.docId}
                  docDate={docDate}
                  labResults={results}
                  approvedText={approved.redacted.text}
                  ask={ask}
                  onRan={onRan}
                  trendRows={trendRows}
                />
              </>
            ) : (
              docText !== null && (
                <RedactionReview
                  text={docText}
                  spans={[...spans, ...customSpans]}
                  removedIds={removedIds}
                  onToggle={toggleSpan}
                  onAddCustom={addCustomSpan}
                  onApprove={() => void onApprove()}
                  approving={approving}
                  approveError={approveError}
                />
              )
            )}
          </>
        )}
        </main>
      <DisclaimerFooter />
    </>
  )
}

/**
 * Builds the on-device retrieval index over the approved REDACTED text
 * (vectors live in IndexedDB on this device), then renders the intelligence
 * panel (routed ask) and the trend chart across all approved documents.
 */
function RetrievalSection({
  docId,
  docDate,
  labResults,
  approvedText,
  ask,
  onRan,
  trendRows,
}: {
  docId: string
  docDate: string | null
  labResults: LabResult[]
  approvedText: string
  ask: (question: string) => Promise<AskOutcome>
  onRan: (info: { target: 'device' | 'cloud'; cloudPreview?: string }) => void
  trendRows: Array<{ result: LabResult; docId: string; docDate: string | null }>
}) {
  const [chunks, setChunks] = useState<Chunk[]>([])
  const [indexReady, setIndexReady] = useState(false)
  const [indexError, setIndexError] = useState<string | null>(null)
  // Indexing starts immediately on mount (the effect kicks it off).
  const [indexing, setIndexing] = useState(true)

  const build = useCallback(async () => {
    try {
      const docChunks = chunkLines({ docId, lines: approvedText.split('\n') })
      await buildIndex(docChunks, getEmbedder())
      setChunks(docChunks)
      setIndexError(null)
      setIndexReady(true)
    } catch (err) {
      setChunks([])
      setIndexError(
        err instanceof Error ? err.message : 'On-device indexing unavailable.',
      )
    } finally {
      setIndexing(false)
    }
  }, [docId, approvedText])

  useEffect(() => {
    queueMicrotask(() => void build())
  }, [build])

  const docChunks = chunks.length > 0
    ? chunks
    : chunkLines({ docId, lines: approvedText.split('\n') })
  const labRows = labResults.map((result) => ({ result, docId, docDate }))

  if (indexing) {
    return <p role="status" className="intel-panel">Indexing on-device…</p>
  }

  if (indexError !== null || !indexReady) {
    // Indexing failed (e.g. the embedding model could not download) — the
    // ask path still works with keyword-only retrieval, so never disable it.
    return (
      <>
        {indexError !== null && (
          <p role="status" className="intel-panel">
            Semantic search is unavailable ({indexError}). Answers continue
            with keyword matching.
          </p>
        )}
        <IntelligencePanel
          docId={docId}
          chunks={docChunks}
          ask={ask}
          onRan={onRan}
          labRows={labRows}
        />
      </>
    )
  }

  return (
    <>
      <IntelligencePanel
        docId={docId}
        chunks={docChunks}
        ask={ask}
        onRan={onRan}
        labRows={labRows}
      />
      <TrendsPanel labRows={trendRows} />
    </>
  )
}

export default App
