import { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Loader2,
  Monitor,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { CleanupCandidates } from '../utils/historyFilters';
import {
  collectCleanupSelectionIds,
  type CleanupResult,
  type CleanupSelection,
} from '../hooks/useCleanup';

export interface CleanupSheetProps {
  candidates: CleanupCandidates;
  isCleaning: boolean;
  lastResult: CleanupResult | null;
  isPcOnline: boolean;
  onRun: (selection: CleanupSelection) => void | Promise<unknown>;
  onRequestPcCleanup: () => void | Promise<string | null>;
  onClose: () => void;
}

interface CleanupOptionConfig {
  key: keyof CleanupSelection;
  label: string;
  itemsCount: number;
  jsonCount: number;
  accentClass: string;
}

const OPTION_DESCRIPTION =
  'Se quitan de la app y sus JSON pasan a _AutoCut_Jobs/_archivo';

function formatOptionCounter(itemsCount: number, jsonCount: number): string {
  const total = itemsCount + jsonCount;
  if (total === 0) return '0';
  if (itemsCount > 0 && jsonCount > 0) {
    return `${total} (${itemsCount} ítems + ${jsonCount} JSON)`;
  }
  if (itemsCount > 0) {
    return `${itemsCount} ${itemsCount === 1 ? 'ítem' : 'ítems'}`;
  }
  return `${jsonCount} JSON`;
}

export function CleanupSheet({
  candidates,
  isCleaning,
  lastResult,
  isPcOnline,
  onRun,
  onRequestPcCleanup,
  onClose,
}: CleanupSheetProps) {
  const [selection, setSelection] = useState<CleanupSelection>({
    conError: true,
    sinUsar: true,
    terminados: false,
    analisisAntiguos: true,
  });
  const [pcRequestStatus, setPcRequestStatus] = useState<'idle' | 'sent'>('idle');

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isCleaning) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isCleaning, onClose]);

  const options = useMemo<CleanupOptionConfig[]>(
    () => [
      {
        key: 'conError',
        label: 'Con error',
        itemsCount: candidates.conError.items.length,
        jsonCount: candidates.conError.jobFileIds.length,
        accentClass: 'text-[#ff6ca9]',
      },
      {
        key: 'sinUsar',
        label: 'Sin usar desde hace más de 7 días',
        itemsCount: candidates.sinUsar.items.length,
        jsonCount: candidates.sinUsar.jobFileIds.length,
        accentClass: 'text-[#fcee0a]',
      },
      {
        key: 'terminados',
        label: 'Terminados y ya guardados en Drive',
        itemsCount: candidates.terminados.items.length,
        jsonCount: candidates.terminados.jobFileIds.length,
        accentClass: 'text-[#34d399]',
      },
      {
        key: 'analisisAntiguos',
        label: 'Análisis antiguos',
        itemsCount: 0,
        jsonCount: candidates.analisisAntiguos.jobFileIds.length,
        accentClass: 'text-[#00f0ff]',
      },
    ],
    [candidates]
  );

  const selectedIds = useMemo(
    () => collectCleanupSelectionIds(candidates, selection),
    [candidates, selection]
  );

  const hasAnyChecked =
    selection.conError ||
    selection.sinUsar ||
    selection.terminados ||
    selection.analisisAntiguos;

  const totalSelected = selectedIds.itemIds.length + selectedIds.jobFileIds.length;
  const isRunDisabled = isCleaning || !hasAnyChecked || totalSelected === 0;

  const toggleOption = (key: keyof CleanupSelection) => {
    setSelection((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const handleRunClick = () => {
    if (isRunDisabled) return;
    void onRun(selection);
  };

  const handlePcCleanupClick = async () => {
    if (isCleaning || !isPcOnline) return;
    setPcRequestStatus('idle');
    const fileId = await onRequestPcCleanup();
    if (fileId) {
      setPcRequestStatus('sent');
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="cleanup-sheet-title"
      data-testid="cleanup-sheet"
      onClick={(event) => {
        if (event.target === event.currentTarget && !isCleaning) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#05060a]/85 backdrop-blur-md p-0 sm:p-4"
    >
      <div className="flex h-[100dvh] sm:h-auto sm:max-h-[90dvh] w-full sm:max-w-lg flex-col bg-[#0c0f1a] sm:rounded-2xl border-t sm:border border-[#00f0ff]/30 shadow-[0_0_48px_rgba(0,240,255,0.16)] overflow-hidden">
        {/* Sticky Header with safe-area top inset on mobile */}
        <header className="shrink-0 border-b border-[#00f0ff]/20 bg-[#05060a]/90 pt-safe-modal px-safe">
          <div className="sm:hidden flex justify-center pt-2.5 pb-1" aria-hidden="true">
            <span className="h-1 w-10 rounded-full bg-[#384A69]" />
          </div>
          <div className="flex items-center justify-between gap-3 px-4 py-3.5 sm:px-5 sm:py-4">
            <div className="flex items-center gap-2.5 min-w-0">
              <Sparkles className="h-5 w-5 text-[#00f0ff] shrink-0" />
              <h2
                id="cleanup-sheet-title"
                className="font-display text-lg font-semibold text-[#EEF5FF] truncate"
              >
                Limpiar historial y trabajos
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={isCleaning}
              aria-label="Cerrar panel de limpieza"
              data-testid="cleanup-sheet-close-btn"
              className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-[#00f0ff]/25 text-[#94A8C4] hover:border-[#00f0ff]/60 hover:text-[#00f0ff] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00f0ff] disabled:opacity-45 transition-colors shrink-0"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </header>

        {/* Scrollable Sheet Content */}
        <div className="flex-1 overflow-y-auto px-safe">
          <div className="px-4 py-4 sm:px-5 sm:py-5 space-y-4">
            {/* Fixed Reassurance Banner */}
            <div
              data-testid="cleanup-safety-notice"
              className="flex items-start gap-3 rounded-lg border border-[#34d399]/35 bg-[#34d399]/10 px-3.5 py-3"
            >
              <ShieldCheck className="h-5 w-5 text-[#34d399] shrink-0 mt-0.5" />
              <p className="text-sm font-medium text-[#EEF5FF] leading-snug">
                Los vídeos finales y los brutos de Drive no se tocan.
              </p>
            </div>

            {/* Four Cleanup Category Checkboxes */}
            <fieldset className="space-y-2.5" disabled={isCleaning}>
              <legend className="sr-only">Elementos a limpiar</legend>
              {options.map((option) => {
                const checked = selection[option.key];
                const totalCount = option.itemsCount + option.jsonCount;
                return (
                  <label
                    key={option.key}
                    data-testid={`cleanup-option-${option.key}`}
                    className={`flex min-h-[64px] cursor-pointer items-start gap-3.5 rounded-lg border px-3.5 py-3 transition-colors focus-within:ring-2 focus-within:ring-[#00f0ff]/70 ${
                      checked
                        ? 'border-[#00f0ff]/45 bg-[#05060a]/90'
                        : 'border-[#00f0ff]/18 bg-[#05060a]/45 hover:border-[#00f0ff]/35'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleOption(option.key)}
                      data-testid={`cleanup-checkbox-${option.key}`}
                      className="mt-0.5 h-5 w-5 shrink-0 rounded border-[#00f0ff]/45 bg-[#0c0f1a] accent-[#00f0ff]"
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-sm font-medium text-[#EEF5FF] leading-snug">
                          {option.label}
                        </span>
                        <span
                          data-testid={`cleanup-count-${option.key}`}
                          className={`shrink-0 font-mono text-xs font-semibold tabular-nums ${
                            totalCount > 0 ? option.accentClass : 'text-[#8EA2BD]'
                          }`}
                        >
                          {formatOptionCounter(option.itemsCount, option.jsonCount)}
                        </span>
                      </div>
                      <p className="text-xs text-[#94A8C4] leading-relaxed">
                        {OPTION_DESCRIPTION}
                      </p>
                    </div>
                  </label>
                );
              })}
            </fieldset>

            {/* Completion Summary */}
            {lastResult && (
              <div
                role="status"
                aria-live="polite"
                data-testid="cleanup-result-summary"
                className="flex items-start gap-2.5 rounded-lg border border-[#00f0ff]/35 bg-[#00f0ff]/10 px-3.5 py-3 text-sm text-[#EEF5FF]"
              >
                <CheckCircle2 className="h-4 w-4 text-[#00f0ff] shrink-0 mt-0.5" />
                <p className="font-mono text-xs sm:text-sm tabular-nums leading-relaxed">
                  {lastResult.itemsQuitados} vídeos quitados · {lastResult.archivados}{' '}
                  trabajos archivados
                  {lastResult.fallidos > 0 ? ` · ${lastResult.fallidos} fallidos` : ''}
                </p>
              </div>
            )}

            {/* Separate PC Section */}
            <section
              data-testid="cleanup-pc-section"
              className="rounded-lg border border-[#00f0ff]/20 bg-[#05060a]/70 p-4 space-y-3"
            >
              <div className="flex items-center gap-2">
                <Monitor className="h-4 w-4 text-[#00f0ff] shrink-0" />
                <h3 className="font-display text-sm font-semibold text-[#EEF5FF]">PC</h3>
              </div>

              {isPcOnline ? (
                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={() => void handlePcCleanupClick()}
                    disabled={isCleaning}
                    data-testid="cleanup-pc-temp-btn"
                    className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-md border border-[#00f0ff]/40 bg-[#00f0ff]/10 px-4 text-sm font-medium text-[#EEF5FF] hover:border-[#00f0ff]/75 hover:bg-[#00f0ff]/18 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00f0ff] disabled:opacity-45 transition-colors"
                  >
                    {isCleaning ? (
                      <Loader2 className="h-4 w-4 animate-spin text-[#00f0ff]" />
                    ) : (
                      <Trash2 className="h-4 w-4 text-[#00f0ff]" />
                    )}
                    Vaciar temporales del PC
                  </button>
                  {pcRequestStatus === 'sent' && (
                    <p
                      role="status"
                      data-testid="cleanup-pc-sent-status"
                      className="text-xs text-[#34d399]"
                    >
                      Solicitud enviada al PC. Los temporales se vaciarán en unos segundos.
                    </p>
                  )}
                </div>
              ) : (
                <p
                  data-testid="cleanup-pc-offline-msg"
                  className="text-xs text-[#8EA2BD] leading-relaxed"
                >
                  Enciende el PC para vaciar sus temporales
                </p>
              )}
            </section>
          </div>
        </div>

        {/* Sticky Bottom CTA Footer with safe-area bottom padding */}
        <footer className="shrink-0 border-t border-[#00f0ff]/20 bg-[#05060a]/95 px-safe pb-safe">
          <div className="px-4 pt-3 pb-4 sm:px-5">
            <button
              type="button"
              onClick={handleRunClick}
              disabled={isRunDisabled}
              data-testid="cleanup-run-btn"
              className="cyber-btn-primary inline-flex min-h-[48px] w-full items-center justify-center gap-2 px-5 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00f0ff] focus-visible:ring-offset-2 focus-visible:ring-offset-[#05060a] disabled:opacity-45 disabled:cursor-not-allowed"
            >
              {isCleaning ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Limpiando…
                </>
              ) : (
                <>
                  <Trash2 className="h-4 w-4" />
                  {totalSelected > 0 ? `Limpiar (${totalSelected})` : 'Limpiar'}
                </>
              )}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
