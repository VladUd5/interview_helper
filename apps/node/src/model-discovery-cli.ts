import { discoverModels } from './providers/model-discovery.js';

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== '--offline')) {
  console.error('Usage: npm run models:discover -- [--offline]');
  process.exitCode = 1;
} else {
  try {
    console.log(JSON.stringify(await discoverModels(process.env, args[0] === '--offline'), null, 2));
  } catch {
    console.error('Model candidate inventory could not be read.');
    process.exitCode = 1;
  }
}
