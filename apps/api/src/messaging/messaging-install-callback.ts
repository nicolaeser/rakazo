import type { Hono } from "hono";

/**
 * The redirect registered with each chat app that connects workspaces. It only hands the browser
 * on: the signed-in web app finishes, so only the person who started the connection can.
 */
export function mountMessagingInstallCallback(
  app: Hono,
  deps: { connectable: readonly string[]; webOrigin: string },
) {
  app.get("/api/v1/messaging/install/:provider/callback", (c) => {
    const provider = c.req.param("provider");
    if (!deps.connectable.includes(provider)) return c.notFound();
    const target = new URL(`/messaging/${provider}/callback`, deps.webOrigin);
    target.search = new URL(c.req.url).search;
    return c.redirect(target.toString());
  });
}
