// Reading and updating git-ignored env files (.dev.vars, .dev.vars.step-07)
// without ever printing a value. Used by the connector-password and
// create-hyperdrive scripts.
import { readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";

export function readEnvFile(file: string): Record<string, string | undefined> {
  return parseEnv(readFileSync(file, "utf8"));
}

/**
 * Sets KEY="value" lines in an env file: replaces a line that is already
 * there, or adds it at the end. Every other line is kept as it is.
 */
export function setEnvValues(file: string, values: Record<string, string>): void {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  for (const [key, value] of Object.entries(values)) {
    // Values we write are URLs and generated passwords: no quotes or newlines.
    if (/["\n\r]/.test(value)) throw new Error(`Refusing to write ${key}: it contains a quote or a newline.`);
    const line = `${key}="${value}"`;
    const at = lines.findIndex((l) => l.startsWith(`${key}=`));
    if (at >= 0) lines[at] = line;
    else {
      if (lines.at(-1) === "") lines.pop();
      lines.push(line, "");
    }
  }
  writeFileSync(file, lines.join("\n"), { mode: 0o600 });
}

/** `--name value` from the command line. */
export function flag(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}
