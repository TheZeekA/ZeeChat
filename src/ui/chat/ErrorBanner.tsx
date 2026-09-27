import { AlertTriangle, RotateCw, Settings } from "lucide-react";
import { useUi } from "../../stores/ui";
import { Button } from "../common/Button";

export interface ErrorBannerProps {
  message: string;
  onRetry?(): void;
}

const looksLikeConfig = (m: string) => /api key|unauthori[sz]ed|401|403|not set|can't reach|connection refused|not found|no provider/i.test(m);

export function ErrorBanner({ message, onRetry }: ErrorBannerProps) {
  return (
    <div role="alert" className="my-2 flex flex-wrap items-center gap-2 rounded-xl border border-red-400/40 bg-red-500/10 px-3 py-2 text-sm text-primary">
      <AlertTriangle className="h-4 w-4 shrink-0 text-danger" />
      <span className="selectable min-w-0 flex-1 break-words">{message}</span>
      {looksLikeConfig(message) && (
        <Button variant="secondary" size="sm" onClick={() => useUi.getState().openSettings("providers")}>
          <Settings className="h-3.5 w-3.5" /> Settings
        </Button>
      )}
      {onRetry && (
        <Button variant="secondary" size="sm" onClick={onRetry}>
          <RotateCw className="h-3.5 w-3.5" /> Retry
        </Button>
      )}
    </div>
  );
}
