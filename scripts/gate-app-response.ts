import { isRecord } from "../src/github-response.ts";

export const parseGateApp = (app: unknown) => {
  if (
    !isRecord(app) ||
    typeof app.client_id !== "string" ||
    typeof app.html_url !== "string" ||
    typeof app.id !== "number" ||
    !Number.isSafeInteger(app.id) ||
    app.id < 1 ||
    typeof app.pem !== "string" ||
    typeof app.slug !== "string" ||
    !(app.webhook_secret === null || typeof app.webhook_secret === "string")
  ) {
    return null;
  }
  const { client_id, html_url, id, pem, slug, webhook_secret } = app;
  return { client_id, html_url, id, pem, slug, webhook_secret };
};
