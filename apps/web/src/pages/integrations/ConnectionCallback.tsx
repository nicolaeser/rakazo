import { Trans } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import { Button } from "@rakazo/ui-web";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { PageLoading } from "../../components/PageLoading";
import { errorText } from "../../lib/query/user-error";

/** The server's own reason for refusing the connection, such as an expired sign-in. */
function refusal(error: unknown): string | undefined {
  if (!(error instanceof ORPCError) || error.status < 400 || error.status >= 500) return undefined;
  return errorText(error, "") || undefined;
}

/**
 * Where a provider sends the browser back after the signed-in user approved a connection:
 * finishes it as that user, then opens the settings section it belongs to.
 */
export function ConnectionCallbackPage({
  complete,
  settings,
}: {
  complete: (input: { state: string; code: string }) => Promise<unknown>;
  settings: string;
}) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [failure, setFailure] = useState<{ reason?: string | undefined }>();
  const handled = useRef(false);
  const settingsPath = `/app?settings=${settings}`;
  useEffect(() => {
    if (handled.current) return;
    handled.current = true;
    const state = params.get("state");
    const code = params.get("code");
    if (!state || !code) {
      setFailure({});
      return;
    }
    complete({ state, code }).then(
      () => navigate(settingsPath, { replace: true }),
      (error: unknown) => setFailure({ reason: refusal(error) }),
    );
  }, [complete, navigate, params, settingsPath]);
  if (!failure) return <PageLoading />;
  return (
    <div className="grid min-h-screen place-items-center bg-background p-6 text-center">
      <div className="max-w-md">
        <div className="text-balance text-heading3 text-foreground">
          {failure.reason ?? <Trans>Could not connect</Trans>}
        </div>
        <Button type="button" className="mt-5" onClick={() => navigate(settingsPath)}>
          <Trans>Return to Rakazo</Trans>
        </Button>
      </div>
    </div>
  );
}
