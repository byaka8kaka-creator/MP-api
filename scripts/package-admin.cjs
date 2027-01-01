const path = require('node:path');
const { packager } = require('@electron/packager');
const root = path.resolve(__dirname,'..');

packager({
  dir: path.join(root,'apps','server'),
  name: 'MP API Admin',
  executableName: 'MP API Admin',
  platform: 'win32',
  arch: 'x64',
  electronVersion: require('electron/package.json').version,
  electronZipDir: process.env.ELECTRON_ZIP_DIR,
  out: path.join(root,'dist'),
  asar: true,
  overwrite: true,
  prune: false,
  afterCopy: [async ({buildPath})=>require('./copy-server-core.cjs')(buildPath)],
  ignore: file => Boolean(file) && !/^\/(?:node_modules(?:\/|$)|admin(?:\/|$)|(?:server|promotions|listener|administration|archive|queue|catalog|execute|reports|funnel)\.cjs$|(?:schema|grant-runtime)\.sql$|package\.json$)/.test(file),
}).then(paths=>console.log(paths)).catch(e=>{ console.error(e); process.exitCode=1; });
