import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { storeCreditedHotspotPhoto } from '../src/modules/hotspots/hotspot-gallery-attribution';

const photo = { mimetype: 'image/jpeg', buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) };
const credit = {
  title: 'Temple hall', photographer: 'Sailko', sourceUrl: 'https://commons.wikimedia.org/?curid=111573707',
  license: 'CC BY 3.0', licenseUrl: 'https://creativecommons.org/licenses/by/3.0/',
};

test('stores the original bytes and credits before creating the gallery row', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hotspot-caption-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const saved = await storeCreditedHotspotPhoto(directory, photo, JSON.stringify(credit), async filename => {
    assert.match(filename, /^credited-[a-f0-9]{32}\.jpg$/);
    assert.deepEqual(await readFile(join(directory, filename)), photo.buffer);
    assert.deepEqual(JSON.parse(await readFile(join(directory, filename + '.attribution.json'), 'utf8')), credit);
    return { name: filename };
  });
  assert.equal(saved.row.name, saved.filename);
});

test('rejects unsupported attribution or photo payload and cleans up if the gallery write fails', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hotspot-caption-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const persist = async () => { throw Error('Gallery write failed'); };
  await assert.rejects(storeCreditedHotspotPhoto(directory, photo, JSON.stringify({ ...credit, sourceUrl: 'https://example.com/' }), persist),
    /Commons source/);
  await assert.rejects(storeCreditedHotspotPhoto(directory, { ...photo, buffer: Buffer.from('not a JPEG') }, JSON.stringify(credit), persist),
    /JPEG or PNG/);
  await assert.rejects(storeCreditedHotspotPhoto(directory, photo, JSON.stringify(credit), persist), /Gallery write failed/);
  assert.deepEqual(await readdir(directory), []);
});
