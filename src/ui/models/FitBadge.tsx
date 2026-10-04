import { fitLabel, formatBytes, type FitEstimate } from "../../engine/vram";
import { cn } from "../../lib/cn";

const TONE: Record<FitEstimate["verdict"], string> = {
  gpu: "border-emerald-600/40 text-emerald-600",
  partial: "border-amber-500/50 text-amber-500",
  cpu: "border-red-400/40 text-danger",
  unknown: "border-line text-tertiary",
};

/** "Fits on GPU" / "Partial offload (~N% on GPU)" / "CPU only", with the size breakdown as a tooltip. */
export function FitBadge({ fit, nCtx, className }: { fit: FitEstimate; nCtx: number; className?: string }) {
  const breakdown =
    `Estimate at ${nCtx.toLocaleString()} tokens of context: weights ${formatBytes(fit.weightsBytes)} + KV cache ${formatBytes(fit.kvBytes)}` +
    ` + ~${formatBytes(fit.overheadBytes)} buffers/overhead = ${formatBytes(fit.totalBytes)}` +
    (fit.upperBound ? ". Sliding-window attention: the real KV cache is smaller (upper bound)." : ".");
  return (
    <span
      className={cn("inline-flex items-center whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[11px] font-medium", TONE[fit.verdict], className)}
      title={breakdown}
      data-verdict={fit.verdict}
    >
      {fitLabel(fit)}
    </span>
  );
}
