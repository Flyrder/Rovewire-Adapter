import { writeFile } from 'node:fs/promises';
import * as adapter from '../../dist/dsh-host.js';

export const inject = [...adapter.inject, 'webServer'];

export async function apply(ctx) {
  const root = process.env.ROVEWIRE_LOCAL_ROOT;
  if (!root || ctx.webServer.host !== '127.0.0.1') {
    throw new Error('Local profile required');
  }
  const paths = JSON.parse(process.env.ROVEWIRE_LOCAL_WORKSPACES || 'null') ?? [root + '/workspace'];
  const entries = await mountWorkspaces(ctx.workspaceRegistry, paths, process.env.ROVEWIRE_DSH_IMPORT === '1');
  const workspace = entries.values().next().value;
  await writeFile(root + '/dsh-mounts.json', JSON.stringify([...entries.values()]));
  if(workspace)await writeFile(root + '/workspace-id', workspace.id);
  await adapter.apply(ctx, {
    port: Number(process.env.ROVEWIRE_DSH_PORT??0),
    ready(port){process.send?.({action:'ready',port});}, tokenFile: root + '/dsh-auth',
    registerDisable(disable) {
      process.on('message', msg => {
        if (msg?.action !== 'disable') return;
        disable();
        process.send?.({ action: 'disabled' });
      });
    },
  });
}

export async function mountWorkspaces(registry, paths, importAll) {
  const entries = new Map();
  for (const path of paths) {
    const current = registry.list().find(item => adapter.workspaceDirectory(registry, item) === path);
    const entry = current ?? await registry.create(path, path === paths[0] ? 'Rovewire' : path.split('/').pop());
    const directory = adapter.workspaceDirectory(registry, entry);
    if (!directory) throw new Error('A workspace must have a single directory');
    entries.set(entry.id, {id:entry.id, path:directory});
  }
  if (importAll) {
    for (const workspace of registry.list()) {
      const path = adapter.workspaceDirectory(registry, workspace);
      if (path) entries.set(workspace.id, {id:workspace.id, path});
    }
  }
  return entries;
}
