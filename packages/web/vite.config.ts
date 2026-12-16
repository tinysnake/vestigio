import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { defineConfig } from "vite-plus";

export default defineConfig({
  resolve: { tsconfigPaths: true },
  ssr: { noExternal: [/^@vestigio\//] },
  plugins: [nitro(), tanstackStart(), viteReact(), tailwindcss()],
});
