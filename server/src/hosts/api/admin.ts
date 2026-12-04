import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import type { User } from "../../auth";
import type { HostConfig } from "../../config";
import { HttpError } from "../../shared/HttpError";
import { readObject } from "../../shared/requests";
import type { peekCertificate } from "../certpeek";
import type { HostClient } from "../client";
import { HostEnrollment } from "../HostEnrollment";
import type { HostRegistry } from "../HostRegistry";

/** `PATCH /:id` with `{ name }`: changes the display name of a managed host. Used by the CLI route and by the web page. */
export function renameHandler(registry: HostRegistry): MiddlewareHandler {
  return async (context) => {
    const id = context.req.param("id") ?? "";
    context.set("auditHost" as never, id as never);
    const body = await readObject(context);
    if (typeof body.name !== "string" || !body.name.trim() || body.name.length > 64)
      throw new HttpError(400, "name is required: a non-empty string of at most 64 characters");
    const hostEntry = await registry.rename(id, body.name.trim());
    return context.json({ id, name: hostEntry.host.name, url: hostEntry.host.url, source: hostEntry.source });
  };
}

// Audit every add and remove. Attached per route, because this router is mounted next to the forwarding routes.
const audit: MiddlewareHandler = async (context, next) => {
  await next();
  const response = context.get("user" as never) as User | undefined;
  const host = (context.get("auditHost" as never) as string | undefined) ?? "unknown";
  console.log(
    `audit user=${response?.username ?? response?.sub ?? "unknown"} role=${response?.role ?? "read"} host=${host} ${context.req.method} ${new URL(context.req.url).pathname} ${context.res.status}`,
  );
};

/** Host management for the CLI: read a node certificate, add, rename and remove a managed host. */
export function hostAdminApi(options: {
  registry: HostRegistry;
  makeClient: (hostConfig: HostConfig) => HostClient;
  peek?: typeof peekCertificate;
}): Hono {
  const enrollment = new HostEnrollment(options);
  const hono = new Hono();

  hono.post("/probe", async (context) => context.json(await enrollment.probe(await readObject(context))));

  hono.post("/", audit, async (context) => {
    const body = await readObject(context);
    if (typeof body.id === "string") context.set("auditHost" as never, body.id as never);
    const host = await enrollment.enroll(body);
    return context.json({ id: host.id, name: host.name, url: host.url, source: "managed" }, 201);
  });

  hono.patch("/:id", audit, renameHandler(options.registry));

  hono.delete("/:id", audit, async (context) => {
    const id = context.req.param("id");
    context.set("auditHost" as never, id as never);
    await options.registry.remove(id);
    return context.body(null, 204);
  });

  return hono;
}
