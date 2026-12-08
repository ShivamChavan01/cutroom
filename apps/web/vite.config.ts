import { defineConfig, loadEnv, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { assistantHandler } from "./server/assistant";
import { fileShareStorage, shareHandler } from "./server/share";
import { s3ConfigFromEnv, s3ShareStorage } from "./server/s3Storage";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig(({ mode }) => {
  const installAssistant = (server: Pick<ViteDevServer, "middlewares">) => {
    const env = { ...loadEnv(mode, here("."), ""), ...process.env };
    const handler = assistantHandler(env);
    // Sharing stores on this disk, or in the S3-compatible bucket named by
    // SHARE_S3_* (the same settings the hosted function uses).
    const s3 = s3ConfigFromEnv(env);
    const publishKey = env.SHARE_PUBLISH_KEY?.trim();
    const share = shareHandler(
      s3 === null ? fileShareStorage(env.CUTROOM_SHARE_DIR ?? here("../../.cutroom-shares")) : s3ShareStorage(s3),
      { localWritesOnly: true, ...(publishKey ? { publishKey } : {}) },
    );
    server.middlewares.use((request, response, next) => {
      if (request.url?.startsWith("/api/assistant/")) void handler(request, response);
      else if (request.url === "/api/share" || request.url?.startsWith("/api/share/") || request.url?.startsWith("/api/share?")) void share(request, response);
      else next();
    });
  };
  return {
    define: {
      "import.meta.env.VITE_VERCEL_ANALYTICS": JSON.stringify(process.env.VERCEL === "1" ? "true" : "false"),
    },
    plugins: [react(), tailwindcss(), {
      name: "cutroom-assistant",
      configureServer: installAssistant,
      configurePreviewServer: installAssistant,
    }],
    server: { port: 5173 },
    build: {
      rollupOptions: {
        input: {
          main: here("./index.html"),
          perf: here("./perf.html"),
          headed: here("./headed.html"),
          merge: here("./merge.html"),
        },
      },
    },
  };
});
