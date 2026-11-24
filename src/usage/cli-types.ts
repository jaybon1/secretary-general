/**
 * The AI kinds (a CLI used on a subscription), defined once in scripts/lib/cli-types.json: how each is started, how the
 * prompt goes in, its model argument, the variable that points it at an account's own config folder, its login command,
 * whether its usage can be read, whether one PC can hold several accounts of it. providers.json's "type" names one.
 * Readers: run-job-other-cli.ps1 and Use-Provider (providers.ps1 Get-CliType, the PowerShell side), `node src/cli.ts
 * subscription add/remove` (usage/subscription-command.ts) and auto's pick (usage/subscription-routing.ts).
 * The file is part of the code, so it is read from this copy (not from a test's temp root).
 */
import { PROJECT_ROOT } from '../core/config.ts';
import { readJsonFile } from '../core/json-file.ts';
import { scriptPath } from '../core/paths.ts';

export interface CliType {
  label: string;
  /** claude-code: Claude Code (work sessions and run-job); other-cli: run-job only, through run-job-other-cli.ps1. */
  runner: 'claude-code' | 'other-cli';
  command: string;
  args?: string[];
  promptVia: 'stdin' | 'file';
  modelArg?: string;
  /** The variable naming an account's config folder (CLAUDE_CONFIG_DIR, CODEX_HOME); null: one login per PC. */
  configDirEnv: string | null;
  /** The folder name `subscription add` gives a new account under the user folder ({x}: the name without subscription-). */
  configDirName?: string;
  loginCommand: string;
  /** How its usage is read (providers.json "usage"): none keeps it out of the usage reader's list and out of auto's pick. */
  usage: 'claude-usage' | 'agy' | 'none';
  /** A kind auto may pick (a Claude Code subscription: work sessions run on it too). */
  autoPick: boolean;
  multiAccount: boolean;
  /** `subscription add` installs the usage guard (status line and hook) into the account's config folder. */
  usageGuard: boolean;
  providerDefaults?: Record<string, unknown>;
  verified: boolean;
  docs?: string;
}

/** Every kind, by name; an unreadable file is none (nothing is picked, add refuses every kind). */
export function readCliTypes(root = PROJECT_ROOT): Record<string, CliType> {
  const t = readJsonFile<{ types?: Record<string, CliType> }>(scriptPath('cliTypes', root))?.types;
  return t && typeof t === 'object' ? t : {};
}

/** The kinds auto may pick: a Claude Code runner whose usage can be read. */
export function autoPickTypes(types = readCliTypes()): Set<string> {
  return new Set(Object.entries(types).filter(([, t]) => t.autoPick && t.runner === 'claude-code' && t.usage !== 'none').map(([n]) => n));
}
