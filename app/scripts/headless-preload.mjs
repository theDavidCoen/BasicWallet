import { register } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
process.env.TSX_TSCONFIG_PATH = path.join(here, "headless-tsconfig.json");

register("./headless-rn-stubs.mjs", import.meta.url);
