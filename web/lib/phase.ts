export type Phase = 0 | 1 | 2 | 3;

export function asPhase(value: number): Phase {
  if (value === 0 || value === 1 || value === 2 || value === 3) return value;
  throw new Error(`unknown phase ${value}`);
}

export function marketStatus(phase: Phase, released: boolean): string {
  switch (phase) {
    case 0:
      return "Empty";
    case 1:
      return released ? "Measuring" : "Open";
    case 2:
      return "Settled";
    case 3:
      return "Refunded";
    default: {
      const unexpected: never = phase;
      return unexpected;
    }
  }
}

export function phaseLabel(phase: Phase): string {
  switch (phase) {
    case 0:
      return "EMPTY";
    case 1:
      return "OPEN";
    case 2:
      return "SETTLED";
    case 3:
      return "REFUNDED";
    default: {
      const unexpected: never = phase;
      return unexpected;
    }
  }
}

export function bondMark(
  phase: Phase,
  boundMs: bigint,
  measuredLatencyMs: bigint,
  isWinningBond: boolean,
): string {
  switch (phase) {
    case 0:
    case 1:
      return "posted";
    case 2:
      if (isWinningBond) return "winner";
      if (boundMs >= measuredLatencyMs) return "lost, refunded";
      return "missed, refunded";
    case 3:
      return "refunded";
    default: {
      const unexpected: never = phase;
      return unexpected;
    }
  }
}
