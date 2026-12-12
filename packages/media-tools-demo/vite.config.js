import basicSsl from "@vitejs/plugin-basic-ssl";

// Ports are configurable via env vars so the e2e tests can pin dedicated,
// collision-free ports. When `VITE_PORT` is set (test mode) we also enable
// `strictPort` so vite fails loudly instead of silently moving to another
// port; for regular `pnpm run dev` the port stays 5173 and can auto-increment.
//
// The dev server only listens on localhost; use `pnpm run dev --host` to
// expose it on your network on purpose.
const explicitVitePort = process.env.VITE_PORT;
const vitePort = Number(explicitVitePort) || 5173;
const backendPort = Number(process.env.BACKEND_PORT) || 3000;

/** @type {Record<string, import("vite").ProxyOptions>} */
const proxy = {
  "/backend": {
    target: `http://127.0.0.1:${backendPort}`,
    changeOrigin: false,
    secure: false,
    ws: false,
    rewrite: (path) => path.replace(/^\/backend/, ""),
  },
};

/** @type {import("vite").UserConfig} */
export default {
  plugins: [basicSsl()],
  server: {
    port: vitePort,
    strictPort: Boolean(explicitVitePort),
    proxy,
  },
  // Used by the e2e tests (`vite build && vite preview`)
  preview: {
    port: vitePort,
    strictPort: Boolean(explicitVitePort),
    proxy,
  },
  build: {
    target: "ES2022",
  },
};
