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
  afterCopy: [async ({buildPath:dir}) => {
    const fs = require('node:fs/promises');
    for (const name of ['config-package','model','json','dates','processings','workbook-processing','processing-plan','schedule','presets','limits','runner','datasets','campaign-report']) {
      const file = 'src/core/'+name+'.cjs';
      await fs.cp(path.join(root,file),path.join(dir,file));
    }
    await fs.cp(path.join(root,'src/schedule-times.js'),path.join(dir,'src/schedule-times.js'));
    await fs.cp(path.join(root,'node_modules/lossless-json'),path.join(dir,'node_modules/lossless-json'),{recursive:true});
  }],
  ignore: file => Boolean(file) && !/^\/(?:node_modules(?:\/|$)|admin(?:\/|$)|(?:server|listener|administration|catalog|execute|reports|funnel)\.cjs$|(?:schema|grant-runtime)\.sql$|package\.json$)/.test(file),
}).then(paths=>console.log(paths)).catch(e=>{ console.error(e); process.exitCode=1; });
