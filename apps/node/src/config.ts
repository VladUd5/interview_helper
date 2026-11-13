export interface NodeConfig {
  grpcPort: number;
  httpPort: number;
  logLevel: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): NodeConfig {
  return {
    grpcPort: Number(env.GRPC_PORT ?? 50051),
    httpPort: Number(env.HTTP_PORT ?? 8080),
    logLevel: env.LOG_LEVEL ?? 'info',
  };
}
