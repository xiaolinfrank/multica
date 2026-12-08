import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { shouldScopeInsecureTls } from "./server-config";

export function defaultAiUpstreamCaCertPath(): string {
  return join(homedir(), ".multica", "certs", "bayclaw-ca.pem");
}

function loadCustomCaBundle(caCertPath: string | null): string[] | undefined {
  if (!caCertPath) return undefined;
  try {
    const pem = readFileSync(caCertPath, "utf8").trim();
    return pem ? [...tls.rootCertificates, pem] : undefined;
  } catch {
    return undefined;
  }
}

export function createAiUpstreamAgent(
  target: URL,
  options: {
    expectedHost: string;
    allowSelfSignedCert: boolean;
    caCertPath: string | null;
    keepAlive: boolean;
    createConnection?: http.ClientRequestArgs["createConnection"];
  },
): http.Agent {
  let agent: http.Agent;
  if (target.protocol === "https:") {
    const insecure = shouldScopeInsecureTls(
      target.toString(),
      options.expectedHost,
      options.allowSelfSignedCert,
    );
    const ca = insecure ? undefined : loadCustomCaBundle(options.caCertPath);
    agent = new https.Agent({
      keepAlive: options.keepAlive,
      rejectUnauthorized: !insecure,
      ...(ca ? { ca } : {}),
    });
  } else {
    agent = new http.Agent({ keepAlive: options.keepAlive });
  }

  // Node calls the agent's socket factory with its merged TLS options.
  if (options.createConnection) agent.createConnection = options.createConnection;
  return agent;
}
