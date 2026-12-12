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
  if (!env.SETUP_VP_ENV_FILE || value === undefined) {
    return;
  }
  if (!ENV_NAME_RE.test(name)) {
    throw new Error("Invalid environment variable name");
  }
  writeFileSync(
    env.SETUP_VP_ENV_FILE,
    `if [ -z "\${${name}:-}" ]; then export ${name}=${shellQuote(value)}; fi\n`,
    { encoding: "utf8", flag: "a" },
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
