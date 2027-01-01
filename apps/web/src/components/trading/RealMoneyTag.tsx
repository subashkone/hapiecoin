// HC-SH-158 (ADR-182; trading-safety rule 5): the mark on everything that can send an order to an exchange with no
// test environment. Solid red like the LIVE pill, because it is live; and never the TESTNET tag's colour, so the two
// cannot be taken for each other.
import { cn } from "@hapiecoin/ui";

export function RealMoneyTag({ label, className }: { label: string; className?: string | undefined }) {
  return (
    <span className={cn("micro inline-flex items-center rounded border border-loss bg-loss px-1 font-bold text-white", className)} title={`Orders here go to ${label} itself, for real money: ${label} has no test environment`} data-testid="real-money">
      REAL MONEY
    </span>
  );
}
