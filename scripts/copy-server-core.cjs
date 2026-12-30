const fs=require('node:fs');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
module.exports=function copyCore(dir) {
    for (const name of ['config-package','model','json','dates','processings','workbook-processing','processing-plan','schedule','presets','limits','runner','datasets','campaign-report']) {
      const file = 'src/core/'+name+'.cjs';
      fs.cpSync(path.join(root,file),path.join(dir,file));
    }
    fs.cpSync(path.join(root,'src/schedule-times.js'),path.join(dir,'src/schedule-times.js'));
    fs.cpSync(path.join(root,'node_modules/lossless-json'),path.join(dir,'node_modules/lossless-json'),{recursive:true});
};
