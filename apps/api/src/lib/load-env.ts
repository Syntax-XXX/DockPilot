import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Reads the .env files of a development checkout. Variables that are already set win. In
 * production the environment comes from the service manager and neither file has to exist.
 */
for (const file of ['../../.env', '.env']) {
  const path = resolve(process.cwd(), file);
  if (existsSync(path)) process.loadEnvFile(path);
}
