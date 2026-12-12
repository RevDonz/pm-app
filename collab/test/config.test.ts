import { describe, expect, test } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";
import { BASE_URL, randomSecret, testEnv } from "./helpers.js";

function refusal(env: NodeJS.ProcessEnv): ConfigError {
  try {
    loadConfig(env);
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return e as ConfigError;
  }
  throw new Error("loadConfig accepted the environment");
}

describe("loadConfig", () => {
  test("config refuses secrets shorter than 32 bytes, equal secrets, 'ganti-' placeholders and a missing BASE_URL", () => {
    // A valid environment loads, with the spec defaults.
    const env = testEnv({ PORT: undefined, INTERNAL_PORT: undefined, TRUSTED_PROXIES: undefined });
    const cfg = loadConfig(env);
    expect(cfg.port).toBe(1234);
    expect(cfg.internalPort).toBe(1235);
    expect(cfg.internalBind).toBe("127.0.0.1");
    expect(cfg.apiInternalUrl).toBe("http://127.0.0.1:8790");
    expect(cfg.baseUrl).toBe(BASE_URL);
    expect(cfg.collabTokenSecret).toEqual(Buffer.from(env.COLLAB_TOKEN_SECRET!, "utf8"));
    expect(cfg.collabToApiSecret).toEqual(Buffer.from(env.COLLAB_TO_API_SECRET!, "utf8"));
    expect(cfg.apiToCollabSecret).toEqual(Buffer.from(env.API_TO_COLLAB_SECRET!, "utf8"));
    expect(cfg.trustedProxies.map(String)).toEqual(["127.0.0.1/32", "::1/128", "172.16.0.0/12"]);

    // Exactly 32 bytes is enough; 31 is not. Multi-byte characters count as bytes.
    expect(() => loadConfig(testEnv({ COLLAB_TOKEN_SECRET: "a".repeat(32) }))).not.toThrow();
    for (const key of ["COLLAB_TOKEN_SECRET", "COLLAB_TO_API_SECRET", "API_TO_COLLAB_SECRET"]) {
      const short = "s".repeat(31);
      const e = refusal(testEnv({ [key]: short }));
      expect(e.message).toContain(key);
      expect(e.message).not.toContain(short); // a refusal never echoes a secret
      refusal(testEnv({ [key]: undefined }));
      refusal(testEnv({ [key]: "" }));
    }
    expect(() => loadConfig(testEnv({ COLLAB_TOKEN_SECRET: "é".repeat(16) }))).not.toThrow(); // 32 bytes

    // Equal secrets, any pair.
    const same = randomSecret();
    refusal(testEnv({ COLLAB_TOKEN_SECRET: same, COLLAB_TO_API_SECRET: same }));
    refusal(testEnv({ COLLAB_TOKEN_SECRET: same, API_TO_COLLAB_SECRET: same }));
    const e = refusal(testEnv({ COLLAB_TO_API_SECRET: same, API_TO_COLLAB_SECRET: same }));
    expect(e.message).not.toContain(same);

    // .env.example placeholders.
    for (const key of ["COLLAB_TOKEN_SECRET", "COLLAB_TO_API_SECRET", "API_TO_COLLAB_SECRET"]) {
      refusal(testEnv({ [key]: "ganti-dengan-rahasia-acak-minimal-32-byte" }));
    }

    // BASE_URL: required, an origin without path/query/fragment, normalised like a browser Origin.
    refusal(testEnv({ BASE_URL: undefined }));
    refusal(testEnv({ BASE_URL: "" }));
    refusal(testEnv({ BASE_URL: "localhost:8780" }));
    refusal(testEnv({ BASE_URL: "ftp://example.com" }));
    refusal(testEnv({ BASE_URL: "https://example.com/app" }));
    refusal(testEnv({ BASE_URL: "https://example.com/?x=1" }));
    refusal(testEnv({ BASE_URL: "https://user:pw@example.com" }));
    expect(loadConfig(testEnv({ BASE_URL: "HTTPS://PM.Example.com:443/" })).baseUrl).toBe("https://pm.example.com");
    expect(loadConfig(testEnv({ BASE_URL: "http://localhost:80" })).baseUrl).toBe("http://localhost");

    // Other inputs.
    refusal(testEnv({ PORT: "0" }));
    refusal(testEnv({ PORT: "65536" }));
    refusal(testEnv({ INTERNAL_PORT: "12ab" }));
    refusal(testEnv({ INTERNAL_BIND: "0.0.0.0" })); // G85: no wildcard internal listener
    refusal(testEnv({ INTERNAL_BIND: "::" }));
    refusal(testEnv({ INTERNAL_BIND: "[::]" }));
    refusal(testEnv({ INTERNAL_BIND: "not-an-ip" }));
    expect(loadConfig(testEnv({ INTERNAL_BIND: "172.30.81.3" })).internalBind).toBe("172.30.81.3");
    refusal(testEnv({ API_INTERNAL_URL: undefined }));
    refusal(testEnv({ API_INTERNAL_URL: "http://127.0.0.1:8790/?a=b" }));
    expect(loadConfig(testEnv({ API_INTERNAL_URL: "http://172.30.81.2:8790/" })).apiInternalUrl).toBe(
      "http://172.30.81.2:8790",
    );
    refusal(testEnv({ TRUSTED_PROXIES: "10.0.0.0/33" }));
    refusal(testEnv({ TRUSTED_PROXIES: "nonsense" }));
    expect(loadConfig(testEnv({ TRUSTED_PROXIES: " 10.0.0.0/8 , fd00::/8 " })).trustedProxies.map(String)).toEqual([
      "10.0.0.0/8",
      "fd00::/8",
    ]);

    // All problems are reported at once.
    const all = refusal(testEnv({ BASE_URL: undefined, COLLAB_TOKEN_SECRET: "x" }));
    expect(all.problems.length).toBe(2);
  });

  test("BIND is loopback by default and a wildcard only in production; INTERNAL_BIND never; PORT ≠ INTERNAL_PORT", () => {
    expect(loadConfig(testEnv({ BIND: undefined })).bind).toBe("127.0.0.1");
    expect(loadConfig(testEnv({ BIND: "::1" })).bind).toBe("::1");
    // Not derived from INTERNAL_BIND.
    expect(loadConfig(testEnv({ BIND: undefined, INTERNAL_BIND: "172.30.81.3" })).bind).toBe("127.0.0.1");
    for (const wildcard of ["0.0.0.0", "::", "0:0:0:0:0:0:0:0", "::ffff:0.0.0.0", "::0"]) {
      const e = refusal(testEnv({ BIND: wildcard }));
      expect(e.message).toContain("BIND must not be a wildcard");
      expect(loadConfig(testEnv({ BIND: wildcard, NODE_ENV: "production" })).bind).toBe(wildcard);
      refusal(testEnv({ INTERNAL_BIND: wildcard, NODE_ENV: "production" }));
    }
    refusal(testEnv({ BIND: "[::]", NODE_ENV: "production" }));
    refusal(testEnv({ BIND: "localhost" }));
    refusal(testEnv({ PORT: "8783", INTERNAL_PORT: "8783" }));
    // Outside loopback the listeners need different addresses (AppSec L3).
    refusal(testEnv({ BIND: "172.30.82.3", INTERNAL_BIND: "172.30.82.3", NODE_ENV: "production" }));
    expect(loadConfig(testEnv({ BIND: "172.30.82.3", INTERNAL_BIND: "172.30.81.3" })).bind).toBe("172.30.82.3");
    expect(loadConfig(testEnv({ BIND: "127.0.0.1", INTERNAL_BIND: "127.0.0.1" })).bind).toBe("127.0.0.1");
    refusal(testEnv({ PORT: undefined, INTERNAL_PORT: "1234" })); // default PORT 1234
  });
});
