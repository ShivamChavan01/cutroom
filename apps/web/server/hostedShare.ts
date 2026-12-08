import type { IncomingMessage, ServerResponse } from "node:http";
import { s3ConfigFromEnv, s3ShareStorage } from "./s3Storage.js";
import { shareHandler } from "./share.js";

/**
 * The share API as deployed: S3-compatible storage (Backblaze B2) from
 * environment variables, and a publish password for new uploads and links.
 * With storage or password missing, sharing reports itself unavailable and
 * the editor hides the Share button.
 */
export function hostedShareHandler(env: Readonly<Record<string, string | undefined>>) {
  const config = s3ConfigFromEnv(env);
  const publishKey = env.SHARE_PUBLISH_KEY?.trim();
  if (config === null || !publishKey) {
    return async (_request: IncomingMessage, response: ServerResponse) => {
      response.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify({ error: "Sharing is not configured on this server." }));
    };
  }
  return shareHandler(s3ShareStorage(config), { publishKey });
}
