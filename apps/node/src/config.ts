import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface NodeConfig {
  grpcPort: number;
  httpPort: number;
  logLevel: string;
  showTracker: boolean;
  quickActionsFile: string;
}

/** Repository root: the nearest parent directory holding proto/interview.proto. */
function repoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (fs.existsSync(path.join(dir, 'proto', 'interview.proto'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return process.cwd();
    dir = up;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): NodeConfig {
  return {
    grpcPort: Number(env.GRPC_PORT ?? 50051),
    httpPort: Number(env.HTTP_PORT ?? 8080),
    logLevel: env.LOG_LEVEL ?? 'info',
    showTracker: !['0', 'false', 'no', 'off'].includes((env.SHOW_TRACKER ?? 'true').toLowerCase()),
    quickActionsFile: path.resolve(repoRoot(), env.QUICK_ACTIONS_FILE ?? 'config/quick-actions.yaml'),
  };
}
