// Zero-data-retention policy for Command Code models.
//
// Upstream carries the opt-in in settings.json for hosts where setting a
// process environment variable is inconvenient; this fork additionally requests
// ZDR by default and withholds the header from contributor and free models.
// Command Code documents the `x-cmd-zdr: 1` request header and the `CMD_ZDR`
// CLI environment variable.
import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

/** Top-level settings.json section owned by this provider. */
export const ZDR_SETTINGS_SECTION = "commandcode"
export const ZDR_SETTING_KEY = "enableZDR"

export type ZdrSource = "default" | "settings" | "env"
export type ZdrEnvVar = "CMD_ZDR" | "COMMANDCODE_ZDR"

export interface ZdrState {
  enabled: boolean
  source: ZdrSource
  /** Environment variable that decided ZDR, when `source` is `env`. */
  envVar?: ZdrEnvVar
}

export type ZdrExcludedModelMatcher = string | RegExp

/**
 * Contributor and free models are offered in exchange for data usage, so the
 * `x-cmd-zdr: 1` header must not be sent for them. Command Code's model catalog
 * carries no free/ZDR flag, so this list is the single place to extend: add a
 * `RegExp` for a naming convention or a model id for an unmarked free model.
 */
export const ZDR_EXCLUDED_MODELS: readonly ZdrExcludedModelMatcher[] = [
  // Contributor models, e.g. meta/muse-spark-1.2-contributor.
  /contributor/i,
  // Free models with a name marker, e.g. poolside/laguna-s-2.1-free and
  // inclusionai/ling-3.1-flash:free.
  /(?:^|[:/-])free$/i,
  // Free models without a name marker. Keep in sync with the "Free models"
  // section of src/pricing.ts.
  "stealth/space-bunny-alpha",
]

export function isZdrExcludedModel(modelId: string): boolean {
  return ZDR_EXCLUDED_MODELS.some((matcher) =>
    typeof matcher === "string" ? matcher === modelId : matcher.test(modelId),
  )
}

type Environment = Record<string, string | undefined>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * The host's own settings parser tolerates a leading UTF-8 BOM, so both the
 * reader and the writer do too: a BOM must not silently drop a saved opt-in.
 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** Only a literal boolean counts, so a typo cannot silently weaken privacy. */
export function readZdrSettingValue(settings: unknown): boolean | undefined {
  if (!isRecord(settings)) return undefined
  const section = settings[ZDR_SETTINGS_SECTION]
  if (!isRecord(section)) return undefined
  const value = section[ZDR_SETTING_KEY]
  return typeof value === "boolean" ? value : undefined
}

/** Only a literal `true` enables ZDR, so a typo cannot silently weaken privacy. */
export function readZdrSetting(settings: unknown): boolean {
  return readZdrSettingValue(settings) === true
}

/**
 * `CMD_ZDR` is the documented name; the legacy alias stays supported. `1` opts
 * in, `0` opts out, and both beat a settings file so a shell export cannot be
 * silently weakened (or ignored) by a file.
 */
export function zdrEnvChoice(
  env: Environment = process.env,
): { envVar: ZdrEnvVar; enabled: boolean } | undefined {
  if (env.CMD_ZDR === "1") return { envVar: "CMD_ZDR", enabled: true }
  if (env.COMMANDCODE_ZDR === "1") return { envVar: "COMMANDCODE_ZDR", enabled: true }
  if (env.CMD_ZDR === "0") return { envVar: "CMD_ZDR", enabled: false }
  if (env.COMMANDCODE_ZDR === "0") return { envVar: "COMMANDCODE_ZDR", enabled: false }
  return undefined
}

export function zdrEnvVar(env: Environment = process.env): ZdrEnvVar | undefined {
  return zdrEnvChoice(env)?.envVar
}

/**
 * Resolution order: the environment, then `commandcode.enableZDR` in the agent
 * settings file, then this fork's default of requesting ZDR. Only an explicit
 * `false` in the settings file turns the default off.
 */
export function resolveZdr(settings: unknown, env: Environment = process.env): ZdrState {
  const choice = zdrEnvChoice(env)
  if (choice) return { enabled: choice.enabled, source: "env", envVar: choice.envVar }
  const setting = readZdrSettingValue(settings)
  if (setting !== undefined) return { enabled: setting, source: "settings" }
  return { enabled: true, source: "default" }
}

/**
 * Read the opt-in from the agent settings file itself. Startup uses this instead
 * of the host's merged global+project view: the opt-in is owned by the agent
 * file that saveZdrSetting writes, so a project settings override cannot
 * silently turn it off (or on) after a restart.
 *
 * A missing or unreadable file is "unset"; a malformed file is left for the
 * write path to report rather than failing the provider load.
 */
export async function loadZdrSettings(path: string): Promise<unknown> {
  try {
    return JSON.parse(stripBom(await readFile(path, "utf8")))
  } catch {
    return undefined
  }
}

export function zdrHeaders(state: ZdrState): Record<string, string> | undefined {
  return state.enabled ? { "x-cmd-zdr": "1" } : undefined
}

export function describeZdr(state: ZdrState): string {
  if (state.source === "env")
    return state.enabled
      ? `on (${state.envVar ?? "environment"})`
      : `off (${state.envVar ?? "environment"}=0)`
  if (state.source === "settings")
    return state.enabled
      ? "on (settings.json commandcode.enableZDR)"
      : "off (settings.json commandcode.enableZDR=false)"
  return "on (fork default; set CMD_ZDR=0 to opt out)"
}

/**
 * ZDR headers for one model. Contributor and free models get an empty object
 * rather than `undefined`, because the host merges a re-registration over the
 * previous one and preserves undefined values, which would keep sending a ZDR
 * header after the model is excluded or ZDR is turned off.
 */
export function zdrHeadersForModel(
  modelId: string,
  headers: Record<string, string> | undefined,
): Record<string, string> {
  if (!headers || Object.keys(headers).length === 0 || isZdrExcludedModel(modelId)) return {}
  return headers
}

/**
 * A symlinked settings.json (e.g. a managed file) is updated through its target
 * so the link survives; a dangling link is refused rather than replaced.
 */
async function resolveSettingsTarget(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw new Error("Could not read settings.json in the agent directory; check file permissions")
    }
  }
  const entry = await lstat(path).catch(() => undefined)
  if (entry?.isSymbolicLink()) {
    throw new Error("settings.json is a symlink to a missing file; refusing to replace the link")
  }
  return path
}

/**
 * Persist the opt-in into the agent settings file, preserving every other key.
 *
 * Returns the written settings object so the caller resolves the effective
 * state without waiting for the host to reload the file. The host re-reads the
 * file and merges only the fields it modified on each of its own saves, so this
 * key survives later host writes; writes from separate processes are not
 * coordinated. A malformed file is never overwritten, and an unreadable file is
 * reported instead of replaced.
 */
export async function saveZdrSetting(settingsPath: string, enabled: boolean): Promise<unknown> {
  const path = await resolveSettingsTarget(settingsPath)
  let raw: string | undefined
  try {
    raw = await readFile(path, "utf8")
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw new Error("Could not read settings.json in the agent directory; check file permissions")
    }
  }

  let settings: Record<string, unknown> = {}
  const text = raw === undefined ? undefined : stripBom(raw)
  if (text !== undefined && text.trim() !== "") {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error(
        "Invalid settings.json in the agent directory; refusing to overwrite it. Fix the JSON or set commandcode.enableZDR by hand.",
      )
    }
    if (!isRecord(parsed)) {
      throw new Error("settings.json must contain a JSON object; refusing to overwrite it")
    }
    settings = { ...parsed }
  }
  const section = settings[ZDR_SETTINGS_SECTION]
  settings[ZDR_SETTINGS_SECTION] = {
    ...(isRecord(section) ? section : {}),
    [ZDR_SETTING_KEY]: enabled,
  }

  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    })
    await rename(temporary, path)
  } catch {
    throw new Error("Could not save settings.json in the agent directory; check file permissions")
  } finally {
    // Cleanup must not replace the sanitized error with an OS message containing local paths.
    await rm(temporary, { force: true }).catch(() => {})
  }
  return settings
}
