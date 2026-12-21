import { readFileIfExists } from "./fs.js";

const LINE_BREAK_RE = /\r?\n/;
const URL_PROTOCOL_RE = /^\w+:/;
const AUTH_TOKEN_KEY_RE = /^(\/\/[^/]+)(\/.*):_authToken$/i;
const NODE_AUTH_TOKEN_REF = "${NODE_AUTH_TOKEN}";

export function readNpmrc(file: string): string {
  return readFileIfExists(file) ?? "";
}

export function parseRegistryUrl(input: string): URL {
  try {
    return new URL(input);
  } catch {
    throw new Error(`Invalid registry-url: "${input}". Must be a valid URL.`);
  }
}

export function registryConfigLines(content: string, url: URL, scope?: string) {
  let registryKey = "registry";
  if (scope) {
    const name = scope.startsWith("@") ? scope : `@${scope}`;
    registryKey = `${name.toLowerCase()}:registry`;
  }

  const registryUrl = url.href.endsWith("/") ? url.href : `${url.href}/`;
  const authUrl = registryUrl.replace(URL_PROTOCOL_RE, "");
  const existing = content ? content.split(LINE_BREAK_RE) : [];
  const lines = existing.filter((line) => {
    const key = line.split("=", 1)[0].trim();
    const token = AUTH_TOKEN_KEY_RE.exec(key);
    if (token) {
      const [, host, path] = token;
      return host.toLowerCase() + path !== authUrl;
    }
    return key.toLowerCase() !== registryKey;
  });
  lines.push(`${authUrl}:_authToken=${NODE_AUTH_TOKEN_REF}`, `${registryKey}=${registryUrl}`);
  return lines;
}

export function analyzeProjectNpmrc(content: string) {
  const envVarRefs = new Set<string>();

  for (const rawLine of content.split(LINE_BREAK_RE)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) {
      continue;
    }

    const eq = line.indexOf("=");
    if (eq < 0) {
      continue;
    }
    const value = line.slice(eq + 1).trim();

    for (const m of value.matchAll(/\$\{(\w+)\}/g)) {
      envVarRefs.add(m[1]);
    }
  }

  return {
    envVarRefs,
  };
}
