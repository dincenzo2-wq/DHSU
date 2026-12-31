/**
 * Beginner-friendly editor for the AGENTS.md instruction files the agent loads
 * for every session: the global harness-home file and one Workspace's root
 * file. Templates and snippets are plain localized text; saving goes through
 * the Host workspace service, which owns the paths and the conflict check.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  InstructionsFileView, InstructionsReadValue, WorkspaceId,
} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { EditProjectDialogProps } from './contract/slots.ts'
import css from './RulesEditor.module.css'

type Translate = EditProjectDialogProps['t']

/** Byte budget the instruction loader gives the global and project chains separately. */
const BUDGET_BYTES = 65_536
const TEMPLATES = ['website', 'desktop', 'general'] as const
const SNIPPETS = ['run', 'dont', 'verify'] as const

/** Read/write face shared by the workspace dialog and the global settings section. */
export interface RulesInstructionsIO {
  readonly readInstructions: (workspaceId?: WorkspaceId) => Promise<InstructionsReadValue>
  readonly writeInstructions: (input: {
    readonly workspaceId?: WorkspaceId
    readonly content: string
    readonly expectedUpdatedAt?: string
  }) => Promise<InstructionsFileView>
}

/** Props of the shared rules editor. */
export interface RulesEditorProps extends RulesInstructionsIO {
  /** Workspace whose root file is edited; omitted edits the global file. */
  readonly workspaceId?: WorkspaceId | undefined
  readonly t: Translate
}

function isConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && 'rpcError' in error
    && typeof error.rpcError === 'object' && error.rpcError !== null
    && 'code' in error.rpcError && error.rpcError.code === 'workspace/instructions-conflict'
}

/** Render the shared instruction-file editor for one target file. */
export function RulesEditor({ workspaceId, readInstructions, writeInstructions, t }: RulesEditorProps) {
  const [view, setView] = useState<InstructionsReadValue | undefined>()
  const [draft, setDraft] = useState('')
  const [base, setBase] = useState('')
  const [stamp, setStamp] = useState('')
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)

  const load = useCallback((): void => {
    setLoading(true)
    setLoadFailed(false)
    setConflict(false)
    void readInstructions(workspaceId).then((value) => {
      const target = workspaceId === undefined ? value.global : value.workspace
      setView(value)
      setDraft(target?.content ?? '')
      setBase(target?.content ?? '')
      setStamp(target?.updatedAt ?? '')
      setLoading(false)
    }).catch(() => { setLoadFailed(true); setLoading(false) })
  }, [readInstructions, writeInstructions, workspaceId])

  useEffect(() => { load() }, [load])

  const bytes = useMemo(() => new TextEncoder().encode(draft).length, [draft])
  const dirty = draft !== base
  const overBudget = bytes > BUDGET_BYTES
  const targetView = workspaceId === undefined ? view?.global : view?.workspace

  const insertAtCursor = useCallback((text: string): void => {
    const area = inputRef.current
    const start = area?.selectionStart ?? draft.length
    const end = area?.selectionEnd ?? draft.length
    const prefix = draft.trim() === '' || start === 0 ? '' : '\n'
    const next = `${draft.slice(0, start)}${prefix}${text}${draft.slice(end)}`
    setDraft(next)
    setSaved(false)
    requestAnimationFrame(() => {
      area?.focus()
      const caret = start + prefix.length + text.length
      area?.setSelectionRange(caret, caret)
    })
  }, [draft])

  const fillTemplate = useCallback((kind: (typeof TEMPLATES)[number]): void => {
    setDraft(t(`rules.template.${kind}.body`))
    setSaved(false)
    inputRef.current?.focus()
  }, [t])

  const save = useCallback((): void => {
    if (saving || !dirty) return
    setSaving(true)
    setSaveFailed(false)
    setConflict(false)
    void writeInstructions({
      ...workspaceId === undefined ? {} : { workspaceId },
      content: draft,
      expectedUpdatedAt: stamp,
    }).then((file) => {
      setSaving(false)
      setBase(draft)
      setStamp(file.updatedAt ?? '')
      setView(current => current === undefined ? current : workspaceId === undefined
        ? { ...current, global: file }
        : { ...current, workspace: file })
      setSaved(true)
    }).catch((error: unknown) => {
      setSaving(false)
      if (isConflict(error)) setConflict(true)
      else setSaveFailed(true)
    })
  }, [dirty, draft, saving, stamp, workspaceId, writeInstructions])

  if (loading) return <p className={css.state}>{t('rules.loading')}</p>
  if (loadFailed || view === undefined) {
    return (
      <div className={css.state}>
        <p>{t('rules.loadFailed')}</p>
        <Button variant="outline" size="sm" type="button" onClick={load}>{t('rules.reload')}</Button>
      </div>
    )
  }

  return (
    <div className={css.root}>
      <div className={css.chain}>
        <div className={css.chainTitle}>{t('rules.chainTitle')}</div>
        <ChainRow label={t('rules.scopeGlobal')} file={view.global} t={t} />
        {workspaceId !== undefined && view.workspace !== undefined && (
          <ChainRow label={t('rules.scopeWorkspace')} file={view.workspace} t={t} />
        )}
        {workspaceId !== undefined && view.workspaceIsGitRoot === false && (
          <p className={css.warning}>{t('rules.noGitRoot')}</p>
        )}
      </div>
      {draft.trim() === '' && (
        <div className={css.templates}>
          {TEMPLATES.map(kind => (
            <TemplateCard key={kind} kind={kind} disabled={saving} onPick={fillTemplate} label={t(`rules.template.${kind}.title`)} />
          ))}
        </div>
      )}
      <div className={css.snippets}>
        {SNIPPETS.map(kind => (
          <SnippetButton key={kind} disabled={saving} onInsert={insertAtCursor}
            text={t(`rules.snippet.${kind}`)} label={t(`rules.snippetLabel.${kind}`)} />
        ))}
      </div>
      <textarea
        ref={inputRef}
        className={css.input}
        value={draft}
        placeholder={t('rules.placeholder')}
        aria-label={workspaceId === undefined ? t('rules.globalTitle') : t('rules.title')}
        rows={10}
        disabled={saving}
        onChange={(event) => { setDraft(event.currentTarget.value); setSaved(false) }}
      />
      <div className={css.meterRow}>
        <span className={overBudget ? css.overBudget : css.meter}>
          {t('rules.size', { bytes: String(bytes), budget: String(BUDGET_BYTES) })}
        </span>
        <span className={css.meterBar} aria-hidden="true">
          <span className={css.meterFill} style={{ width: `${Math.min(100, bytes / BUDGET_BYTES * 100)}%` }} />
        </span>
      </div>
      {overBudget && <p className={css.warning}>{t('rules.overBudget')}</p>}
      {conflict && (
        <div className={css.state} role="alert">
          <span>{t('rules.conflict')}</span>
          <Button variant="outline" size="sm" type="button" onClick={load}>{t('rules.reload')}</Button>
        </div>
      )}
      {saveFailed && <p className={css.warning} role="alert">{t('rules.saveFailed')}</p>}
      {saved && !dirty && <p className={css.saved}>{t('rules.saved')}</p>}
      <div className={css.actions}>
        <span className={css.targetPath} title={targetView?.path}>{targetView?.path}</span>
        <Button variant="primary" size="sm" type="button" disabled={saving || !dirty} onClick={save}>
          {t('rules.save')}
        </Button>
      </div>
    </div>
  )
}

/** Global rules page of the Settings dialog: the shared editor without a Workspace target. */
export function RulesSettingsSection(
  props: PropsRuntime<'settings.section'> & PropsLocale<'workspace'> & RulesInstructionsIO,
) {
  const { readInstructions, writeInstructions, t } = props
  return (
    <section className={css.section}>
      <h2>{t('rules.globalTitle')}</h2>
      <p className={css.sectionHint}>{t('rules.globalHint')}</p>
      <RulesEditor readInstructions={readInstructions} writeInstructions={writeInstructions} t={t} />
    </section>
  )
}

/** One main template card: a single stable handler even inside the mapped list. */
function TemplateCard({ kind, disabled, onPick, label }: {
  readonly kind: (typeof TEMPLATES)[number]
  readonly disabled: boolean
  readonly onPick: (kind: (typeof TEMPLATES)[number]) => void
  readonly label: string
}) {
  const pick = useCallback((): void => { onPick(kind) }, [kind, onPick])
  return (
    <button type="button" className={css.templateCard} disabled={disabled} onClick={pick}>
      {label}
    </button>
  )
}

/** One snippet button that inserts its localized block at the caret. */
function SnippetButton({ disabled, onInsert, text, label }: {
  readonly disabled: boolean
  readonly onInsert: (text: string) => void
  readonly text: string
  readonly label: string
}) {
  const insert = useCallback((): void => { onInsert(text) }, [onInsert, text])
  return (
    <Button variant="ghost" size="sm" type="button" disabled={disabled} onClick={insert}>{label}</Button>
  )
}

/** One file of the load-order chain: its scope, path, and size or absence. */
function ChainRow({ label, file, t }: {
  readonly label: string
  readonly file: InstructionsFileView
  readonly t: Translate
}) {
  return (
    <div className={css.chainRow}>
      <span className={css.chainScope}>{label}</span>
      <span className={css.chainPath} title={file.path}>{file.path}</span>
      <span className={css.chainSize}>{file.exists ? `${file.bytes} B` : t('rules.missing')}</span>
    </div>
  )
}
