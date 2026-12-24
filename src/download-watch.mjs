import fs from 'node:fs';
import path from 'node:path';
import { assertLocal, inspectFile } from './maintenance-files.mjs';

// The directory is shared with human viewers and other MCP sessions. A new
// filename alone is not permission to remove a file from the browser.
function names(dir) {
  if (!assertLocal(dir)) return [];
  const handle = fs.opendirSync(dir);
  const result = [];
  try {
    for (let ent; (ent = handle.readSync());) {
      if (result.length >= 10000) throw new Error('FLOW_DOWNLOAD_LIMIT');
      result.push(ent.name);
    }
  } finally { handle.closeSync(); }
  return result;
}

export function watchDownload(page, dir) {
  const before = new Set(names(dir));
  const expected = [];
  const listener = download => expected.push(download.suggestedFilename());
  page.on('download', listener);
  return {
    stop() { page.off('download', listener); },
    ready() {
      const fresh = names(dir).filter(name => !before.has(name));
      if (fresh.some(name => /\.(crdownload|tmp|part|partial)$/i.test(name))) return null;
      if (expected.length !== 1) return null;
      const suggested = expected[0];
      const matched = fresh.includes(suggested);
      // Chrome may insert a numeric suffix if a name already exists. Adopt
      // only an unambiguous copy and leave the original in Downloads.
      const { name, ext } = path.parse(suggested);
      const collision = fresh.filter(candidate => candidate.startsWith(name + ' (') &&
        candidate.endsWith(')' + ext) && /^\d+$/.test(candidate.slice(name.length + 2, -ext.length - 1)));
      if (!matched && (!before.has(suggested) || collision.length !== 1)) return null;
      const file = inspectFile(dir, path.join(dir, matched ? suggested : collision[0]));
      if (!file || !file.size) return null;
      return { path: file.path, expectedIdentity: file.identity, removeSource: matched };
    },
  };
}
