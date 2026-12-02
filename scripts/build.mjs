// Bundles everything with esbuild into ./dist (or the folder named by BUILD_OUT, which must stay inside the project so that
// the compiled files can find node_modules):
//   dist/server.mjs, dist/cli.mjs   Node entry points (npm packages stay external)
//   dist/web/                       the chat web app (index.html, chat.js, chat.css, icon, manifest)
//   dist/tests/*.mjs                compiled tests
import { build } from "esbuild";
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";

const out = process.env.BUILD_OUT || "dist";
rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/web`, { recursive: true });

const common = { bundle: true, logLevel: "warning", target: "es2022" };
const node = { ...common, platform: "node", format: "esm", packages: "external", outExtension: { ".js": ".mjs" } };

// BUILD_TESTS=0 (the Docker image) leaves the tests out: they need packages that a production install does not have.
const tests =
  process.env.BUILD_TESTS === "0"
    ? []
    : readdirSync("src/tests")
        .filter((file) => file.endsWith(".ts"))
        .map((file) => `src/tests/${file}`);

await Promise.all([
  build({ ...node, entryPoints: { server: "src/server/main.ts", cli: "src/cli/cli.ts" }, outdir: out }),
  ...(tests.length ? [build({ ...node, entryPoints: tests, outdir: `${out}/tests` })] : []),
  build({ ...common, platform: "browser", format: "esm", entryPoints: ["src/web/chat.ts", "src/web/chat.css"], outdir: `${out}/web`, minify: true }),
]);

for (const file of ["index.html", "icon.svg", "manifest.webmanifest"]) copyFileSync(`src/web/${file}`, `${out}/web/${file}`);
console.log("build ok");
