import type { D1Migration } from "cloudflare:test";

import type { Env as GatewayEnv } from "../src/index.ts";

declare global {
  namespace Cloudflare {
    interface Env extends GatewayEnv {
      readonly TEST_MIGRATIONS: D1Migration[];
    }
  }
}
