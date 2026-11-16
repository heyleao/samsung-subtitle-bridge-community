import { loadConfig } from './config.js';
import { Engine, chooseFile } from './engine.js';
import { SubtitleStore } from './store.js';

const config = await loadConfig();
const files = await new Engine(config.engineUrl).files();
if (!process.argv[2]) {
  console.log(JSON.stringify({ selected: files.filter(f => f.selected).map(f => ({ filename: f.filename, size: f.size })) }));
} else {
  const file = chooseFile(files, { filename: process.argv[2] });
  const store = new SubtitleStore(config);
  const key = await store.prepare(file);
  console.log(JSON.stringify({ status: 'ready', opaqueKey: key, result: store.lastJob }));
}
