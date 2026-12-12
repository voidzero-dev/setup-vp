import { writeFileSync } from "node:fs";

const ENV_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Quote a value for POSIX shells. GitLab and CircleCI run the env file as shell code,
 * so `$(...)` and backticks in a version or a path must stay literal text.
 */
export function shellQuote(value: string): string {
  return `'${String(value).replaceAll("'", String.raw`'\''`)}'`;
}

/**
 * Append one variable to the env file that later steps load (`$BASH_ENV` on CircleCI).
 * Use this function for each write to that file: it rejects unsafe names and quotes each value.
 */
export function exportShellEnv(
  name: string,
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!env.SETUP_VP_ENV_FILE || value === undefined) {
    return;
  }
  if (!ENV_NAME_RE.test(name)) {
    throw new Error("Invalid environment variable name");
  }
  const line =
    env.SETUP_VP_ENV_FORMAT === "powershell"
      ? `$env:${name} = '${value.replaceAll("'", "''")}'\n`
      : `export ${name}=${shellQuote(value)}\n`;
  writeFileSync(env.SETUP_VP_ENV_FILE, line, {
    encoding: "utf8",
    flag: "a",
  });
}
