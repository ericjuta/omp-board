// Run under systemd with a private RuntimeDirectory and UMask=0077.
import { boardReader, viewerServer } from './server.mjs';
import { realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Serve never gives a tagged device a login, so a tag the operator names here is
// the only way to admit one. Tags come from the tailnet policy, never the request.
const TAG = /^tag:[a-z0-9][a-z0-9-]{0,62}$/;
export function parseServeConfig(env) {
  const { VIEWER_AUTHORITY: authority, VIEWER_LOGIN: login, VIEWER_DEVICE_TAGS: rawTags, VIEWER_SERVE_PORT: raw = '11443' } = env;
  const port = Number(raw);
  if (!/^[1-9]\d{0,4}$/.test(raw) || port > 65535) throw new Error('Invalid VIEWER_SERVE_PORT');

  const suffix = port === 443 ? '' : `:${port}`;
  const hostname = authority?.split(':', 1)[0];
  if (!hostname || hostname.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/.test(hostname) ||
      authority !== hostname + suffix) {
    throw new Error('VIEWER_AUTHORITY must be a *.ts.net hostname with the configured HTTPS port (omitted for 443)');
  }
  const tags = typeof rawTags === 'string' && rawTags.trim()
    ? [...new Set(rawTags.split(',').map(tag => tag.trim()))]
    : [];
  if (tags.length > 20 || tags.some(tag => !TAG.test(tag))) {
    throw new Error('VIEWER_DEVICE_TAGS must be comma-separated tailnet tags such as tag:eric-macbook');
  }
  // A login admits user-owned devices; a tag admits tagged ones, which Serve can
  // never name by login. One of the two has to admit a request.
  if (!login && !tags.length) throw new Error('Set VIEWER_LOGIN to the exact Tailscale login, or VIEWER_DEVICE_TAGS');
  return { authority, login, tags };
}

// Node resolves this module through symlinks; resolve the launch path the same
// way, or a checkout reached through a symlink would start nothing and exit 0.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { RUNTIME_DIRECTORY: dir, VIEWER_CHANNEL: channel } = process.env;
  const serve = parseServeConfig(process.env);
  const info = await stat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('Private socket directory owned by the viewer UID required');
  }
  process.umask(0o077);
  viewerServer(boardReader({ channel, boardPort: 4100 }), { serve }).listen(join(dir, 'viewer.sock'));
}
