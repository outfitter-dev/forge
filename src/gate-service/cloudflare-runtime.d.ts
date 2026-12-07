/** Keep the Workers base class typed without adding Workers globals to Bun. */
declare module "cloudflare:workers" {
  import type { CloudflareWorkersModule } from "@cloudflare/workers-types/index.ts";
  export const DurableObject: typeof CloudflareWorkersModule.DurableObject;
}
