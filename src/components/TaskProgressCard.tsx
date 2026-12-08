import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  RotateCcw,
} from 'lucide-react';
import type { ActiveTask } from '../utils/activeTask';

export interface TaskProgressCardProps {
  task: ActiveTask;
  onRetry?: () => void;
  onReconnectDrive?: () => void;
  isDriveAuthExpired?: boolean;
}

const ENGINE_LABELS: Record<NonNullable<ActiveTask['engine']>, string> = {
  pc: 'PC',
  cloud: 'Nube',
  local: 'Este móvil',
};

const INDETERMINATE_KEYFRAMES = `
@keyframes autocut-task-indeterminate {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(300%); }
}
`;

export function TaskProgressCard({
  task,
  onRetry,
  onReconnectDrive,
  isDriveAuthExpired = false,
}: TaskProgressCardProps) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (task.updatedAt === null) {
      return undefined;
    }
    setNowMs(Date.now());
    const intervalId = window.setInterval(() => {
      setNowMs(Date.now());
    }, 5000);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [task.updatedAt]);

  const isError = task.status === 'error';
  const isDone = task.status === 'done';
  const isActive = task.status === 'running' || task.status === 'waiting';
  const hasDeterminatePercent =
    typeof task.percent === 'number' && Number.isFinite(task.percent);
  const clampedPercent = hasDeterminatePercent
    ? Math.max(0, Math.min(100, Math.round(task.percent as number)))
    : null;

  const elapsedSeconds =
    task.updatedAt !== null
      ? Math.max(0, Math.floor((nowMs - task.updatedAt) / 1000))
      : null;

  const engineLabel = task.engine ? ENGINE_LABELS[task.engine] : null;

  const containerClasses = isError
    ? 'rounded-lg border border-[#ff2a85]/45 bg-[#ff2a85]/10 p-3.5 sm:p-4'
    : 'rounded-lg border border-[#00f0ff]/25 bg-[#0c0f1a]/90 p-3.5 sm:p-4';

  const engineChipClasses = isError
    ? 'border-[#ff2a85]/40 bg-[#ff2a85]/15 text-[#ff8aba]'
    : task.engine === 'local'
      ? 'border-[#fcee0a]/35 bg-[#fcee0a]/10 text-[#fcee0a]'
      : 'border-[#00f0ff]/35 bg-[#00f0ff]/10 text-[#00f0ff]';

  return (
    <section
      role="status"
      aria-live="polite"
      data-testid="task-progress-card"
      className={[containerClasses, 'space-y-2.5'].join(' ')}
    >
      {isActive && clampedPercent === null && (
        <style>{INDETERMINATE_KEYFRAMES}</style>
      )}

      {/* Línea 1: task.task en negrita + chip del motor (+ porcentaje si aplica) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {isError && (
            <AlertTriangle
              className="h-4 w-4 shrink-0 text-[#ff2a85]"
              aria-hidden="true"
            />
          )}
          {isDone && (
            <CheckCircle2
              className="h-4 w-4 shrink-0 text-[#00f0ff]"
              aria-hidden="true"
            />
          )}
          <span
            className={[
              'text-sm font-bold leading-snug',
              isError ? 'text-[#FFE4F0]' : 'text-[#EEF5FF]',
            ].join(' ')}
          >
            {task.task}
          </span>
          {engineLabel && (
            <span
              className={[
                'inline-flex shrink-0 items-center rounded border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap',
                engineChipClasses,
              ].join(' ')}
            >
              {engineLabel}
            </span>
          )}
        </div>

        {isActive && clampedPercent !== null && (
          <span className="shrink-0 font-mono text-xs font-semibold tabular-nums text-[#fcee0a]">
            {clampedPercent}%
          </span>
        )}
      </div>

      {/* Línea 2: task.subtask en texto secundario (#8EA2BD) */}
      {task.subtask && (
        <p className="text-xs leading-relaxed text-[#8EA2BD]">
          {task.subtask}
        </p>
      )}

      {/* Barra de progreso: solo visible en estados activos (running / waiting) */}
      {isActive && (
        <div
          role="progressbar"
          aria-label={task.task}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={clampedPercent ?? undefined}
          className="relative h-2 w-full overflow-hidden rounded-sm border border-[#00f0ff]/25 bg-[#05060a]"
        >
          {clampedPercent !== null ? (
            <div
              className="h-full w-full origin-left cyber-energy-bar transition-transform duration-150"
              style={{
                transform: `scaleX(${Math.max(0.04, clampedPercent / 100)})`,
              }}
            />
          ) : (
            <div
              className="h-full w-1/3 cyber-energy-bar"
              style={{
                animation: 'autocut-task-indeterminate 1.4s ease-in-out infinite',
              }}
            />
          )}
        </div>
      )}

      {/* Detalle completo de error y botón Reintentar */}
      {isError && (
        <div className="space-y-2.5">
          {task.errorMessage && (
            <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-[#FFD1E6]">
              {task.errorMessage}
            </p>
          )}
          {onRetry && (
            <div>
              <button
                type="button"
                onClick={onRetry}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-md border border-[#ff2a85]/60 bg-[#ff2a85]/20 px-4 py-2 text-xs font-semibold text-[#FFE4F0] transition-colors duration-150 hover:bg-[#ff2a85]/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#ff2a85] whitespace-nowrap"
              >
                <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Reintentar
              </button>
            </div>
          )}
        </div>
      )}

      {/* Aviso de sesión de Google caducada */}
      {isDriveAuthExpired && (
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-md border border-[#fcee0a]/40 bg-[#fcee0a]/10 px-3 py-2">
          <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-[#FEF08A]">
            <KeyRound className="h-4 w-4 shrink-0 text-[#fcee0a]" aria-hidden="true" />
            <span>La sesión de Google ha caducado</span>
          </div>
          {onReconnectDrive && (
            <button
              type="button"
              onClick={onReconnectDrive}
              className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-md border border-[#fcee0a]/60 bg-[#fcee0a] px-4 py-2 text-xs font-semibold text-[#05060a] transition-colors duration-150 hover:bg-[#fde047] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#fcee0a] whitespace-nowrap"
            >
              Reconectar
            </button>
          )}
        </div>
      )}

      {/* Marca temporal relativa */}
      {elapsedSeconds !== null && (
        <p className="text-[11px] font-mono tabular-nums text-[#8EA2BD]/80">
          Actualizado hace {elapsedSeconds} s
        </p>
      )}
    </section>
  );
}

export default TaskProgressCard;
