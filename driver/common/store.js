// A small JSON store in the plugin's private data folder (SB_PLUGIN_DATA_DIR),
// for facts a device cannot report back, such as names it only accepts.
// Without a data folder it keeps values in memory for the session.

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';

export class Store {
  constructor(file = null) {
    this.file = file;
    this.data = {};
    if (file) {
      try {
        const data = JSON.parse(readFileSync(file, 'utf8'));
        this.data = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
      } catch {
        this.data = {};
      }
    }
  }

  get(section, key) {
    return this.data[section]?.[key];
  }

  set(section, key, value) {
    (this.data[section] ??= {})[key] = value;
    if (!this.file) return;
    try {
      mkdirSync(join(this.file, '..'), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      renameSync(tmp, this.file);
    } catch {
      /* a read-only folder keeps the value for this session */
    }
  }
}

let shared = null;
/** The store in the plugin's data folder, if the host gave it one. */
export function pluginStore() {
  if (!shared) {
    const dir = process.env.SB_PLUGIN_DATA_DIR;
    shared = new Store(dir ? join(dir, 'remembered.json') : null);
  }
  return shared;
}
