// 仅连接已经运行的工作室，不自行启动实例、重试或修改任务文件。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';

const options = Object.fromEntries(['project','batch','task','run','file','request','count','control','artifact'].map(k=>[k,{type:'string'}]));
async function main() {
  const {values:v,positionals:[action]} = parseArgs({options,allowPositionals:true});
  const preview = existsSync(new URL('./豆包工作室-批量验收.exe',import.meta.url));
  const freeFast = existsSync(new URL('./豆包工作室-Fast免费验收.exe',import.meta.url));
  const installed = existsSync(new URL('./豆包工作室.exe',import.meta.url));
  const packaged = existsSync(new URL('./resources/app.asar',import.meta.url));
  // 安装包只能按唯一的程序身份连接。仅仓库脚本允许在没有相邻程序时使用默认目录。
  const programs = [preview,freeFast,installed].filter(Boolean).length;
  if (programs !== (packaged ? 1 : 0) || (installed && !existsSync(new URL('./LOCAL_FAST.md',import.meta.url)))) throw Error();
  const profile = freeFast ? 'doubao-studio-free-fast' : preview ? 'doubao-studio-batch-preview' : 'doubao-studio-desktop';
  const dir = v.control || join(process.env.APPDATA,profile,'DoubaoStudioControl');
  const info = JSON.parse(readFileSync(join(dir,'control-info.json'),'utf8'));
  if (info.address !== '127.0.0.1' || !Number.isInteger(info.port) || info.port < 1 || info.port > 65535) throw Error();
  const token = readFileSync(join(dir,'control-token'),'utf8').trim();
  const call = async (path,body) => {
    const response = await fetch('http://127.0.0.1:'+info.port+'/v1/'+path,{
      method:body ? 'POST' : 'GET', redirect:'error',signal:AbortSignal.timeout(20000),
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    if (!response.ok || !data.ok) {
      console.log(JSON.stringify(data));
      process.exitCode=1;
      return null;
    }
    return data;
  };
  const health = await call('health');
  if (!health) return;
  if (!health.ready || health.pid !== info.pid) throw Error();
  if (action === 'health') return health;
  if (action === 'projects' || action === 'accounts') return call(action);
  const id = value => {
    if (!value || !/^[A-Za-z0-9_:-][A-Za-z0-9._:-]{0,159}$/.test(value)) throw Error();
    return value;
  };
  const project = 'projects/'+id(v.project);
  if (!await call(project)) return;
  const arm = (batch,count,requestId) => call(project+'/batches/'+id(batch)+'/arm',{requestId:id(requestId),expectedCount:count});
  if (['validate','import','import-arm'].includes(action)) {
    const raw = readFileSync(v.file);
    const spec = {requestId:id(v.request),csvBase64:raw.toString('base64'),contentSha256:createHash('sha256').update(raw).digest('hex'),
      assetRootId:'studio',executionIntent:'hold',assignPolicy:'preserve_then_fill_missing'};
    if (action === 'import-arm' && v.request.length > 155) throw Error();
    const result = await call(project+'/imports/csv',{...spec,dryRun:action==='validate'});
    if (action !== 'import-arm' || !result) return result;
    console.log(JSON.stringify(result));
    return arm(result.batchId,result.rows.length,v.request+'-arm');
  }
  if (action === 'arm') return arm(v.batch,Number(v.count),v.request);
  const tasks = project+'/batches/'+id(v.batch)+'/tasks';
  if (action === 'query') return call(tasks+(v.task ? '/'+id(v.task) : ''));
  if (action === 'artifacts') return call(tasks+'/'+id(v.task)+'/artifacts');
  if (action === 'download') return call(tasks+'/'+id(v.task)+'/artifacts/'+id(v.artifact)+'/download',{requestId:id(v.request)});
  if (action === 'reconcile' || action === 'confirm-generation') return call(tasks+'/'+id(v.task)+'/'+action,{requestId:id(v.request),runId:id(v.run)});
  throw Error();
}
main().then(result => { if (result) console.log(JSON.stringify(result)); }).catch(() => {
  console.error(JSON.stringify({ok:false,code:'CHECK_INPUT_OR_LOCAL_CONTROL'}));
  process.exitCode=1;
});
