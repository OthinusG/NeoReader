import { build } from "esbuild";
for (const [entry, outfile] of [
  ["src/main.ts", "dist/main.mjs"],
  ["src/qoder-acp.ts", "dist/qoder-acp.mjs"],
])
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    outfile,
  });
