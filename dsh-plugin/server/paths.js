// Where echan keeps its per-user data. This mirrors the app's own path rules so the plugin finds
// the model `echan fetch` installed, on every platform, without depending on the echan repo.
import os from 'node:os';
import path from 'node:path';

const APP_NAME = 'echan';

/**
 * The per-user data folder: Electron's userData for this app name, or ECHAN_HOME when set.
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string }} [ctx]
 */
export function dataDir({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
} = {}) {
  if (env.ECHAN_HOME) return path.resolve(env.ECHAN_HOME);
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', APP_NAME);
  if (platform === 'win32') {
    return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), APP_NAME);
  }
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), APP_NAME);
}

/** The built-in E-chan model folder (installed by `echan fetch`). @param {Parameters<typeof dataDir>[0]} [ctx] */
export const modelDir = (ctx) => path.join(dataDir(ctx), 'model');
/** Cues saved with `define … save` in the Electron app. @param {Parameters<typeof dataDir>[0]} [ctx] */
export const userMotionsPath = (ctx) => path.join(dataDir(ctx), 'motions.user.json');
/** The user config file the Electron app shares (`config.json`). @param {Parameters<typeof dataDir>[0]} [ctx] */
export const settingsPath = (ctx) => path.join(dataDir(ctx), 'config.json');
