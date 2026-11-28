import { readFileSync } from "node:fs";

import { defineConfig } from "vitest/config";

// wrangler turns `import x from "….wasm"` into a compiled module. Under
// vitest the same import gives the file's bytes, which loadCore also takes.
export default defineConfig({
  plugins: [
    {
      name: "wasm-bytes",
      enforce: "pre",
      load(id) {
        if (!id.endsWith(".wasm")) return null;
        const base64 = readFileSync(id).toString("base64");
        return `export default Uint8Array.from(atob(${JSON.stringify(base64)}), (c) => c.charCodeAt(0));`;
      },
    },
  ],
});
