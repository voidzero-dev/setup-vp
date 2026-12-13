import { writeFileSync } from "node:fs";

const ENV_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Quote a value for POSIX shells. GitLab and CircleCI run the env file as shell code,
 * so `$(...)` and backticks in a version or a path must stay literal text.
 */
export function shellQuote(value: string): string {
  return `'${String(value).replaceAll("'", String.raw`'\''`)}'`;
}

/** Check one variable, then append the line that `toLine` gives to the env file. */
function appendShellEnvLine(
  name: string,
  value: string | undefined,
  env: NodeJS.ProcessEnv,
  toLine: (value: string) => string,
): void {
  if (!env.SETUP_VP_ENV_FILE || value === undefined) {
    return;
  }
  if (!ENV_NAME_RE.test(name)) {
    throw new Error("Invalid environment variable name");
  }
  writeFileSync(env.SETUP_VP_ENV_FILE, toLine(value), { encoding: "utf8", flag: "a" });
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
  appendShellEnvLine(name, value, env, (text) =>
    env.SETUP_VP_ENV_FORMAT === "powershell"
      ? `$env:${name} = '${text.replaceAll("'", "''")}'\n`
      : `export ${name}=${shellQuote(text)}\n`,
  );
}

/**
 * Export a variable in a POSIX env file only when the reader has no value for it.
 * Bash sources $BASH_ENV in each nested script, so a plain export there replaces a value
 * that a caller sets for one command, such as a real token in place of a placeholder.
 */
export function exportShellEnvDefault(
  name: string,
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void {
  appendShellEnvLine(
    name,
    value,
    env,
    (text) => `if [ -z "\${${name}:-}" ]; then export ${name}=${shellQuote(text)}; fi\n`,
  );
}

function pathGuard(directory: string, assignment: string): string {
  return `case ":\${PATH}:" in *:${shellQuote(directory)}:*) ;; *) export PATH=${assignment} ;; esac\n`;
}

/**
 * Add directories to PATH in a POSIX env file without replacing the PATH of the reader.
 * Bash sources $BASH_ENV at the start of each non-interactive script, not only at the start
 * of a step. A full PATH value there discards the entries that a parent process added.
 * Each line does nothing when the directory is already in PATH, so nested scripts keep their PATH.
 */
export function extendShellPath(
  directories: { prepend?: Array<string>; append?: Array<string> },
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!env.SETUP_VP_ENV_FILE) {
    return;
  }
  const lines = [
    // Reverse the order: each line puts its directory before the earlier ones.
    ...(directories.prepend ?? [])
      .toReversed()
      .map((directory) => pathGuard(directory, `${shellQuote(directory)}:"\${PATH}"`)),
    ...(directories.append ?? []).map((directory) =>
      pathGuard(directory, `"\${PATH}":${shellQuote(directory)}`),
    ),
  ];
  writeFileSync(env.SETUP_VP_ENV_FILE, lines.join(""), { encoding: "utf8", flag: "a" });
}
