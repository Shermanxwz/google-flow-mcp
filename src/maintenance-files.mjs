import fs from 'node:fs';
import path from 'node:path';

// Flow runs in the host mount namespace. st_dev alone cannot detect bind mounts.
const localTypes = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs', 'tmpfs', 'overlay']);
const inside = (p, root) => root === '/' || p === root || p.startsWith(root + '/');
const decode = x => x.replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8)));
const fail = code => { throw Object.assign(new Error(code), { code }); };
const keepMarkers = ['.keep', '.log-cleanup.keep'];
const ignored = name => /\.(?:crdownload|part|partial|tmp|lock|keep)$/i.test(name) || name === 'LOCK';

export function assertLocal(root, mountinfo = fs.readFileSync('/proc/self/mountinfo', 'utf8')) {
  if (!root || path.resolve(root) !== root || root.split('/').length < 3 ||
      root.split('/').some(part => /^clouddrive/i.test(part)) ||
      ['/mnt', '/media'].some(p => inside(root, p))) {
    fail('FLOW_UNSAFE_DIRECTORY');
  }
  const rows = mountinfo.trim().split('\n').map(line => {
    const [header, fs] = line.split(' - ');
    const parts = header.split(' ');
    if (!fs || !parts[4]) fail('FLOW_MOUNTINFO_INVALID');
    return { dir: decode(parts[4]), root: decode(parts[3]), device: parts[2], type: fs.split(' ')[0] };
  });
  const parent = rows.filter(r => inside(root, r.dir)).sort((a, b) => b.dir.length - a.dir.length)[0];
  if (!parent || !localTypes.has(parent.type) || parent.root !== '/' ||
      rows.some(r => r !== parent && (inside(r.dir, root) || r.dir === parent.dir ||
        (r.device === parent.device && r.root === parent.root && r.dir.length < parent.dir.length)))) {
    fail('FLOW_UNSAFE_MOUNT');
  }
  return checkDirectories(root);
}

function checkDirectories(dir, boundary = null, respectKeep = false) {
  let st;
  let current = '/';
  for (const name of dir.split('/').filter(Boolean)) {
    current = path.join(current, name);
    st = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!st) return null;
    if (!st.isDirectory() || st.isSymbolicLink()) fail('FLOW_UNSAFE_DIRECTORY');
    if (boundary && inside(current, boundary)) {
      if (name === '.git' || (respectKeep && hasMarker(current))) return null;
    }
  }
  return st;
}

function hasMarker(dir) {
  return keepMarkers.some(name => fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }));
}

function describe(root, file, st) {
  return { root, path: file, name: path.basename(file), size: st.size, mtimeMs: st.mtimeMs,
    identity: [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join('/') };
}

export function inspectFile(root, file, { respectKeep = true, checkMount = true } = {}) {
  if (typeof file !== 'string' || path.resolve(file) !== file || !inside(file, root) || file === root ||
      (respectKeep && ignored(path.basename(file)))) return null;
  const top = checkMount ? assertLocal(root) : checkDirectories(root);
  if (!top || !checkDirectories(path.dirname(file), root, respectKeep)) return null;
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.nlink !== 1 || st.dev !== top.dev) return null;
  return describe(root, file, st);
}

export function inventory(root, { keep, dirs, reportOnly = false } = {}) {
  const top = assertLocal(root);
  if (!top) return [];
  const files = [];
  const stack = [[root, 0]];
  let entries = 0;
  const deadline = Date.now() + 2500;
  while (stack.length) {
    const [dir, depth] = stack.pop();
    if (depth > 24 || Date.now() > deadline) fail('FLOW_SCAN_LIMIT');
    if (keep && inside(dir, keep)) continue;
    if (checkDirectories(dir)?.dev !== top.dev) fail('FLOW_DIRECTORY_CHANGED');
    if (!reportOnly && hasMarker(dir)) continue;
    if (depth) dirs?.push(dir);
    const handle = fs.opendirSync(dir);
    try {
      for (let ent; (ent = handle.readSync());) {
        if (++entries > 50000 || Date.now() > deadline) fail('FLOW_SCAN_LIMIT');
        if (ent.isSymbolicLink() || ent.name === '.git') continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          stack.push([full, depth + 1]);
        } else if (ent.isFile() && (reportOnly || !ignored(ent.name))) {
          const st = fs.lstatSync(full, { throwIfNoEntry: false });
          if (st?.isFile() && st.nlink === 1 && st.dev === top.dev) files.push(describe(root, full, st));
        }
      }
    } finally {
      handle.closeSync();
    }
  }
  return files;
}

// Re-read the mount table and identity just before unlink. A replaced name is
// never sufficient evidence that the new file belongs to this run.
export function unlinkExact(row) {
  if (inspectFile(row.root, row.path)?.identity !== row.identity) fail('FLOW_FILE_CHANGED');
  fs.unlinkSync(row.path);
}

export function removeEmpty(root, dirs) {
  if (!dirs.length) return;
  const top = assertLocal(root);
  if (!top) return;
  for (const dir of dirs.reverse()) {
    if (checkDirectories(dir, root, true)?.dev !== top.dev) continue;
    try { fs.rmdirSync(dir); }
    catch (error) { if (!['ENOTEMPTY', 'ENOENT', 'EEXIST'].includes(error.code)) throw error; }
  }
}
