// Read only the installed official public model module. Never boot Harness.
const fs=require('node:fs'),path=require('node:path'),{pathToFileURL}=require('node:url');
(async()=>{try{
  const [root,provider,model]=JSON.parse(process.argv[2]);
  const metadata=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
  const entry=metadata.exports?.['./providers/all']||metadata.exports?.['./providers/*'];
  const target=(typeof entry==='string'?entry:entry?.import?.default||entry?.import||entry?.default)?.replace('*','all');
  if(typeof target!=='string'||!target.startsWith('./'))throw Error();
  const file=path.resolve(root,target);if(!file.startsWith(root+path.sep))throw Error();
  const api=await import(pathToFileURL(file).href);
  const found=api.getBuiltinModels(provider).find(value=>value.id===model&&value.provider===provider);
  process.stdout.write(JSON.stringify(found?{provider:found.provider,id:found.id,reasoning:found.reasoning,thinkingLevelMap:found.thinkingLevelMap}:null));
}catch{process.exitCode=1}})();
