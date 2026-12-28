// `--env staging` or `--env production` for the Node scripts. There is no
// default on purpose: a forgotten word must stop the script, not change production.
import { ENVIRONMENTS, type Environment, type EnvironmentName } from "../environments.ts";
import { flag } from "./env-file.ts";

export function deployedEnvironment(argv: string[]): Environment & { name: EnvironmentName } {
  const name = flag(argv, "--env");
  if (name !== "staging" && name !== "production") {
    console.error("Say which environment: add --env staging or --env production.");
    process.exit(1);
  }
  return { ...ENVIRONMENTS[name], name };
}

/** The same, plus `--env dev`: your dev branches, in .dev.vars and .dev.vars.tenant-<slug>-dev. */
export function databaseFiles(argv: string[]): { name: "dev" | EnvironmentName; shared: string; tenants: RegExp } {
  const suffix = { dev: "-dev", staging: "-staging", production: "" };
  const name = flag(argv, "--env");
  if (name !== "dev" && name !== "staging" && name !== "production") {
    console.error("Say which databases: add --env dev, --env staging or --env production.");
    process.exit(1);
  }
  return {
    name,
    shared: name === "dev" ? ".dev.vars" : ENVIRONMENTS[name].envFiles.shared,
    tenants: new RegExp(`^\\.dev\\.vars\\.tenant-[a-z0-9]+${suffix[name]}$`),
  };
}
