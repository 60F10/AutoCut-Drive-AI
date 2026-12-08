import React from 'react';
import { AlertTriangle, Check, Loader2 } from 'lucide-react';
import {
  FLOW_STEPS,
  stepIndex,
  type FlowStep,
  type TaskStatus,
} from '../utils/activeTask';

export interface FlowStepperProps {
  current: FlowStep;
  status: TaskStatus;
  reachable: FlowStep[];
  onSelect: (step: FlowStep) => void;
}

export function FlowStepper({
  current,
  status,
  reachable,
  onSelect,
}: FlowStepperProps) {
  const currentIdx = stepIndex(current);

  return (
    <nav
      aria-label="Pasos del flujo"
      className="w-full overflow-x-hidden"
    >
      <ol className="flex w-full items-center justify-between gap-1 sm:gap-2">
        {FLOW_STEPS.map((step, idx) => {
          const isCurrent = step.id === current;
          const isPast = idx < currentIdx;
          const isFuture = idx > currentIdx;
          const isReachable = reachable.includes(step.id);
          const isErrorCurrent = isCurrent && status === 'error';
          const isBusyCurrent =
            isCurrent && (status === 'running' || status === 'waiting');

          const badgeClasses = isErrorCurrent
            ? 'border-[#ff2a85] bg-[#ff2a85]/15 text-[#ff2a85]'
            : isCurrent
              ? 'border-[#00f0ff] bg-[#00f0ff]/15 text-[#00f0ff] shadow-[0_0_10px_rgba(0,240,255,0.28)]'
              : isPast
                ? 'border-[#00f0ff]/55 bg-[#00f0ff]/10 text-[#00f0ff]'
                : 'border-[#8EA2BD]/30 bg-[#0c0f1a]/80 text-[#8EA2BD]/60';

          const labelClasses = isErrorCurrent
            ? 'text-[#ff2a85] font-semibold'
            : isCurrent
              ? 'text-[#00f0ff] font-semibold'
              : isPast
                ? 'text-[#EEF5FF]/90 font-medium'
                : 'text-[#8EA2BD]/55 font-normal';

          const connectorActive = idx < currentIdx;

          return (
            <React.Fragment key={step.id}>
              <li className="flex shrink-0 items-center">
                <button
                  type="button"
                  onClick={() => {
                    if (isReachable) {
                      onSelect(step.id);
                    }
                  }}
                  disabled={!isReachable}
                  aria-disabled={!isReachable}
                  aria-current={isCurrent ? 'step' : undefined}
                  className={[
                    'group inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 transition-colors duration-150',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00f0ff] focus-visible:ring-offset-1 focus-visible:ring-offset-[#05060a]',
                    isReachable
                      ? 'cursor-pointer hover:bg-[#00f0ff]/10'
                      : 'cursor-not-allowed opacity-75',
                    isFuture && !isReachable ? 'opacity-50' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  <span
                    className={[
                      'flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-xs font-mono font-semibold tabular-nums transition-colors duration-150',
                      badgeClasses,
                    ].join(' ')}
                    aria-hidden="true"
                  >
                    {isErrorCurrent ? (
                      <AlertTriangle className="h-3.5 w-3.5 text-[#ff2a85]" />
                    ) : isBusyCurrent ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[#00f0ff]" />
                    ) : isPast ? (
                      <Check className="h-3.5 w-3.5 text-[#00f0ff]" />
                    ) : (
                      idx + 1
                    )}
                  </span>

                  <span
                    className={[
                      'whitespace-nowrap text-xs sm:text-[13px] tracking-tight transition-colors duration-150',
                      isCurrent ? 'inline' : 'sr-only sm:not-sr-only sm:inline',
                      labelClasses,
                    ].join(' ')}
                  >
                    {step.label}
                  </span>
                </button>
              </li>

              {idx < FLOW_STEPS.length - 1 && (
                <li
                  aria-hidden="true"
                  className="flex min-w-[8px] flex-1 items-center"
                >
                  <span
                    className={[
                      'block h-[2px] w-full rounded-full transition-colors duration-150',
                      connectorActive
                        ? 'bg-[#00f0ff]/65'
                        : 'bg-[#8EA2BD]/20',
                    ].join(' ')}
                  />
                </li>
              )}
            </React.Fragment>
          );
        })}
      </ol>
    </nav>
  );
}

export default FlowStepper;
