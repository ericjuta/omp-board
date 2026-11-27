// Run under systemd with a private RuntimeDirectory and UMask=0077.
import { boardReader, viewerServer } from './server.mjs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
const { RUNTIME_DIRECTORY: dir, VIEWER_AUTHORITY: authority, VIEWER_LOGIN: login, VIEWER_CHANNEL: channel } = process.env;
const info = await stat(dir);
if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) || !login || !authority?.endsWith('.ts.net:11443')) throw Error('Private socket directory, HTTPS authority and login required');
process.umask(0o077);
viewerServer(boardReader({ channel, boardPort: 4100 }), { serve: { authority, login } }).listen(join(dir, 'viewer.sock'));
