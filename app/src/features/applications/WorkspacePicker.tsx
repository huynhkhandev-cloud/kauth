import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { errorSummary } from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import { IconCheck, IconFolder, IconLayers, IconPlus, IconX } from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { SelectField, type SelectOption } from '@/shared/ui/SelectField.tsx'
import { validateDisplayName } from '@/shared/utils/validation.ts'
import { createWorkspace, listWorkspaces, type Workspace } from './clients.api.ts'

interface WorkspacePickerProps {
  value: string
  disabled: boolean
  onChange: (id: string) => void
}

export function WorkspacePicker({ value, disabled, onChange }: WorkspacePickerProps) {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const [items, setItems] = useState<Workspace[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [reload, setReload] = useState(0)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState('')
  const [inputError, setInputError] = useState<ReturnType<typeof errorSummary> | null>(null)
  const flight = useSingleFlight()

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setLoadError(null)
    listWorkspaces(undefined, controller.signal)
      .then((page) => {
        if (!controller.signal.aborted) {
          setItems(page.items)
          setCursor(page.nextCursor)
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setLoadError(error)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [reload])

  function loadMore() {
    if (!cursor) return
    void flight.run(async () => {
      setLoadError(null)
      try {
        const page = await listWorkspaces(cursor)
        setItems((previous) => [
          ...previous,
          ...page.items.filter((item) => !previous.some(({ id }) => id === item.id)),
        ])
        setCursor(page.nextCursor)
      } catch (error) {
        setLoadError(error)
      }
    })
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const invalid = validateDisplayName(name, locale)
    if (invalid) {
      setInputError({ message: invalid })
      return
    }
    void flight.run(async () => {
      setInputError(null)
      try {
        const workspace = await createWorkspace(name.trim())
        setItems((previous) => [...previous, workspace])
        onChange(workspace.id)
        setEditing(false)
      } catch (error) {
        setInputError(errorSummary(error, locale))
      }
    })
  }

  const controlsDisabled = disabled || loading || flight.pending

  const workspaceOptions = useMemo<SelectOption[]>(() => {
    const opts: SelectOption[] = [
      {
        value: '',
        label: vi ? 'Tất cả ứng dụng của tôi' : 'All my applications',
        description: vi ? 'Hiển thị mọi ứng dụng thuộc mọi workspace' : 'Show applications across all workspaces',
        icon: <IconLayers size={14} />,
      },
    ]
    if (value && !items.some((item) => item.id === value)) {
      opts.push({
        value,
        label: `Workspace · ${value}`,
        icon: <IconFolder size={14} />,
      })
    }
    for (const item of items) {
      opts.push({
        value: item.id,
        label: item.name,
        icon: <IconFolder size={14} />,
      })
    }
    return opts
  }, [items, value, vi])

  return (
    <section className="ap-ws-card" aria-label="Workspace">
      <div className="ap-ws-top">
        <div className="ov-card-head">
          <span className="ov-card-icon">
            <IconFolder size={16} />
          </span>
          <div>
            <label className="panel-title" htmlFor="workspace-filter">
              Workspace
            </label>
            <p className="panel-subtitle">
              {vi
                ? 'Nhóm ứng dụng theo từng dự án hoặc môi trường riêng biệt.'
                : 'Group applications by project or environment.'}
            </p>
          </div>
        </div>

        <div className="ap-ws-controls">
          <div className="ap-ws-select-wrap">
            <SelectField
              id="workspace-filter"
              value={value}
              options={workspaceOptions}
              disabled={controlsDisabled}
              icon={<IconFolder size={14} />}
              onChange={onChange}
            />
          </div>

          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={controlsDisabled}
            onClick={() => {
              setName('')
              setInputError(null)
              setEditing(true)
            }}
          >
            <IconPlus size={14} />
            <span>{vi ? 'Tạo workspace' : 'Create workspace'}</span>
          </button>

          {cursor && (
            <button
              type="button"
              className="btn btn--link"
              onClick={loadMore}
              disabled={disabled || flight.pending}
            >
              {vi ? 'Tải thêm' : 'Load more'}
            </button>
          )}
        </div>
      </div>

      {items.length > 0 && (
        <div className="ap-ws-pills" role="group" aria-label={vi ? 'Chọn nhanh workspace' : 'Quick workspace switcher'}>
          <button
            type="button"
            className={value === '' ? 'ap-ws-pill ap-ws-pill--active' : 'ap-ws-pill'}
            disabled={controlsDisabled}
            onClick={() => onChange('')}
          >
            <span>{vi ? 'Tất cả' : 'All'}</span>
          </button>
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              className={value === item.id ? 'ap-ws-pill ap-ws-pill--active' : 'ap-ws-pill'}
              disabled={controlsDisabled}
              onClick={() => onChange(item.id)}
            >
              <IconFolder size={12} />
              <span>{item.name}</span>
            </button>
          ))}
        </div>
      )}

      {loadError != null && (
        <div className="stack-sm">
          <Alert tone="danger" {...errorSummary(loadError, locale)} />
          {!cursor && (
            <div>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => setReload((n) => n + 1)}
              >
                {vi ? 'Tải lại workspace' : 'Reload workspaces'}
              </button>
            </div>
          )}
        </div>
      )}

      <ModalDialog
        open={editing}
        title={vi ? 'Tạo workspace mới' : 'Create workspace'}
        onClose={() => {
          if (!flight.pending) setEditing(false)
        }}
      >
        <form className="form-stack" onSubmit={submit}>
          {inputError && <Alert tone="danger" {...inputError} />}
          <div className="field">
            <div className="field-row">
              <label className="label" htmlFor="workspace-name">
                {vi ? 'Tên workspace' : 'Workspace name'}
              </label>
              <span className="field-counter">{name.length}/100</span>
            </div>
            <div className="field-box">
              <span className="field-box-icon">
                <IconFolder size={15} />
              </span>
              <input
                id="workspace-name"
                className="field-box-input"
                placeholder={vi ? 'VD: Dự án nội bộ, Môi trường Staging...' : 'e.g. Internal tools, Staging...'}
                required
                autoFocus
                maxLength={100}
                value={name}
                disabled={flight.pending}
                onChange={(event) => setName(event.target.value)}
              />
              {name.length > 0 && !flight.pending && (
                <button
                  type="button"
                  className="field-box-clear"
                  aria-label={vi ? 'Xóa nhanh' : 'Clear'}
                  onClick={() => setName('')}
                >
                  <IconX size={13} />
                </button>
              )}
            </div>
          </div>

          <div className="btn-group justify-end">
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={flight.pending}
              onClick={() => setEditing(false)}
            >
              {t('cancel')}
            </button>
            <button className="btn btn--primary btn--sm" type="submit" disabled={flight.pending}>
              <IconCheck size={14} />
              <span>{vi ? 'Tạo workspace' : 'Create workspace'}</span>
            </button>
          </div>
        </form>
      </ModalDialog>
    </section>
  )
}
