import { execFileSync } from 'node:child_process';
import { cp, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * Builds the working-tree TypeScript server into an isolated temp directory.
 * Works both locally and in the CI `rust` job (which does not run root `pnpm install`).
 */
export async function prepareCurrentTs(root, dir) {
  await mkdir(dir, { recursive: true });
  for (const name of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    await cp(resolve(root, name), resolve(dir, name));
  }
  await cp(resolve(root, 'apps/server'), resolve(dir, 'apps/server'), {
    recursive: true,
    filter: src => !src.endsWith('/node_modules') && !src.endsWith('/dist'),
  });
  execFileSync('pnpm', ['install', '--frozen-lockfile', '--prefer-offline', '--filter', '@dropit/server...'], {
    cwd: dir,
    stdio: 'pipe',
  });
  execFileSync('pnpm', ['--filter', '@dropit/server', 'build'], {
    cwd: dir,
    stdio: 'pipe',
  });
  return dir;
}
