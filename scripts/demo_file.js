// npm run demo:file — starts the local server and prints how to run the pre-recorded-clip demo.
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { createApp, ROOT, FILE_MODE_LABEL } from '../src/server.js';

const clip = process.env.SAMPLE_CLIP_PATH || path.join(ROOT, 'samples', '1020_FullHDwebcam_before_90s.mp4');
const port = Number(process.env.PORT || 3847);
console.log(FILE_MODE_LABEL);
if (!fs.existsSync(clip)) console.log('Clip missing: run scripts/fetch_samples.sh');
if (!process.env.SMARTSPECTRA_API_KEY) console.log('SMARTSPECTRA_API_KEY missing: add it to .env before starting a session.');
const { server } = createApp({ clipPath: clip });
server.listen(port, '127.0.0.1', () => {
  console.log('Open http://127.0.0.1:' + port + ' , agree on the consent screen, then choose "Start with pre-recorded clip".');
});
