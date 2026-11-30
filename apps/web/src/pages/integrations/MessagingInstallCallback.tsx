import { rpc } from "../../lib/query/rpc";
import { ConnectionCallbackPage } from "./ConnectionCallback";

/** Where every chat app that connects a workspace sends the browser back after its sign-in. */
export function MessagingInstallCallbackPage() {
  return (
    <ConnectionCallbackPage
      complete={(input) => rpc.messaging.installations.complete(input)}
      settings="messaging"
    />
  );
}
