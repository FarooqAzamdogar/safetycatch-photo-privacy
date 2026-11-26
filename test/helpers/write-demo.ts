// Writes synthetic demo photos (no real people or places) for trying the app
// and the CLI:  npm run demo-files  ->  test-output/demo/
// Includes a photo with GPS, serial numbers, names and a hidden preview; one
// with (fake) Content Credentials; one genuinely signed with a throwaway test
// certificate; and a drawn cartoon face for trying automatic face finding.

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { encodePng } from '../../scripts/icons.ts';
import { c2paStore } from './c2pa.ts';
import { drawFace } from './drawn-face.ts';
import { app11Jumbf, app1Exif, app1Xmp, buildJpeg, comment } from './jpeg.ts';
import { makeSignedJpeg } from './signed-photo.ts';
import { richExif } from './tiff.ts';
import { richXmp } from './xmp.ts';

const dir = process.argv[2] ?? path.join(import.meta.dirname, '..', '..', 'test-output', 'demo');
mkdirSync(dir, { recursive: true });
writeFileSync(
  path.join(dir, 'demo-phone-photo.jpg'),
  buildJpeg({
    width: 64,
    height: 48,
    meta: [app1Exif(richExif({ orientation: 6, thumbnail: buildJpeg({ width: 8, height: 8 }) })), app1Xmp(richXmp()), comment('Our new flat')],
  }),
);
writeFileSync(
  path.join(dir, 'demo-fake-credentials.jpg'),
  buildJpeg({
    width: 64,
    height: 48,
    meta: app11Jumbf(
      c2paStore({
        signer: { O: 'Example News Org' },
        generator: 'Example Camera App 3.2',
        actions: [{ action: 'c2pa.created', digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture' }],
      }),
    ),
  }),
);
writeFileSync(path.join(dir, 'demo-signed.jpg'), await makeSignedJpeg('Example Signed Camera Org'));
writeFileSync(path.join(dir, 'demo-drawn-face.png'), encodePng(256, 256, drawFace(256)));
console.log(`Synthetic demo photos written to ${dir}`);
