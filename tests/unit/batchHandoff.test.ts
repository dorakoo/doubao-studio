import { describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Account, Task, Project } from '@doubao-studio/contracts';
import { TaskService } from '../../main/core/TaskService';
import { TaskRepository } from '../../main/core/TaskRepository';
import { TaskEventStream } from '../../main/core/TaskEventStream';
import { normalizeTasks } from '../../main/utils/persistenceNormalization';
import { LocalControlServer } from '../../main/control/LocalControlServer';
import { CsvBatches } from '../../main/control/CsvBatches';
import { composerProgram, type EntryReport } from '../../src/utils/composerEntry';
import { closeVideoParamsMenu, type WebviewHandle } from '../../src/utils/doubaoBridge';
import { observeBoundTurn, resolveVideoArtifactInTurn } from '../../src/utils/turnObservation';
import { eligibleGenerationReply } from '../../src/utils/generationReply';
import { classifyGenerationConfirmationText, samePendingConfirmation } from '../../src/utils/generationConfirmation';
import { handleControlCommand } from '../../src/control/handleControlCommand';
import { createAcceptedObservationBinding } from '../../src/utils/acceptedObservation';

async function layout(kind: string, verifyOnly = false): Promise<{ log: string[]; result: EntryReport }> {
  let now = 0, closed = false, selected = verifyOnly, opened = false;
  const log: string[] = [];
  const make = (innerText: string, action = '') => ({
    innerText, closest: () => null, contains: () => true,
    getBoundingClientRect: () => ({width:60,height:30,left:20,top:20}),
    getAttribute: (key: string) => key === 'aria-controls' && action === 'trigger' ? 'menu' : null,
    hasAttribute: () => false,
    click: () => {
      log.push(action);
      if (action === 'entry' || action === 'option') selected = true;
      if (action === 'trigger') opened = true;
      if (action === 'snooze' && kind !== 'stuck') closed = true;
    },
  });
  const question = make('免费 AI 视频生成工具的使用限制？','question');
  const tab = make('视频生成','entry'), trigger = make('对话','trigger');
  // EP01 S08 实测布局。推荐容器在整个编辑区外，“对话”没有关联菜单。
  const outer = {contains: (node: unknown): boolean => node === root};
  const bar = {querySelectorAll: (): unknown[] => [tab, make('图片生成')]};
  const inner = {contains: (): boolean => false};
  const skill = {
    ...tab,
    getAttribute: (key: string): string | null => key === 'data-testid'
      ? kind === 'skill-more' ? 'skill_bar_button_more' : 'skill_bar_button_17' : null,
    matches: (sel: string): boolean => sel.startsWith('button[data-testid'),
    closest: (sel: string): unknown => {
      if (sel.includes('suggest') && sel.includes('class*=')) return kind === 'skill-inside' ? inner : outer;
      if (sel.includes('deterministic-overflow-list')) return kind === 'skill-no-bar' ? null : bar;
      return null;
    },
  };
  const unbound = {...trigger, getAttribute: (): null => null};
  const badgeText = kind === 'badge-image' ? '图片生成' : '视频生成';
  const childBadge = {...make(badgeText,'exit'),contains: (): boolean => false};
  const outerBadge = {...make(badgeText,'exit'),contains: (node: unknown): boolean =>
    node === childBadge && kind !== 'badge-duplicate'};
  const heading = make('下载电脑版');
  const promo = { ...make(kind === 'fee' ? '下载电脑版 使用完整功能 付费' : '下载电脑版 使用完整功能 下次提醒我'),
    offsetParent: null, querySelectorAll: (s: string) => s.startsWith('h1') ? [heading] : [make('下载电脑版','download'),make('下次提醒我','snooze')] };
  const root = { ...make(''), contains: (node: unknown): boolean => node !== outer, querySelectorAll: (sel: string) => {
    if (sel.startsWith('textarea')) return [make('')];
    if (sel === '[data-testid="skill_input_exit_button"]') {
      return selected && kind.startsWith('badge') ? [outerBadge,childBadge] : [];
    }
    if (sel.startsWith('[data-testid')) return selected && !kind.startsWith('badge') ? [tab] : [];
    if (sel.startsWith('[data-valid')) return kind === 'menu' ? [trigger] : kind.startsWith('skill') ? [unbound] : [];
    if (sel.includes('video-model') || sel.includes('creation-params')) {
      if (kind === 'badge-incomplete' && sel.includes('creation-params')) return [];
      return selected && kind !== 'missing-controls' ? [make('')] : [];
    }
    if (sel.startsWith('button')) {
      if (kind === 'remount') return now < 400 ? [make('视频生成','stale')] : [tab];
      if (kind === 'unstable') return [make('视频生成','stale')];
      if (kind.startsWith('skill')) {
        if (now < 600) return [question];
        return kind === 'skill-duplicate' ? [skill,skill] : [skill,question];
      }
      if (kind === 'only' || kind === 'menu' || (kind === 'delay' && now < 500)) return [question];
      if (kind === 'duplicate') return [tab,tab];
      return kind === 'reverse' ? [tab,question] : [question,tab];
    }
    return [];
  }};
  const document = {
    elementFromPoint: () => tab,
    getElementById: () => opened ? {...make(''),querySelectorAll: () => [make('视频生成','option')]} : null,
    querySelectorAll: (sel: string) => {
      if (sel === '#input-engine-container') return [root];
      if (sel.startsWith('h1')) return [heading];
      if (sel.startsWith('[role="dialog"]') && !closed &&
        (['promo','fee','stuck'].includes(kind) || (kind === 'late' && selected))) return [promo];
      return [];
    },
  };
  const result: EntryReport = await runInNewContext(composerProgram('video',verifyOnly), {
    document, window: { getComputedStyle: () => ({ display:'block',visibility:'visible' }) },
    Date:{now:() => now}, setTimeout: (cb: () => void, delay: number) => { now += delay; cb(); },
  }, {timeout:1000});
  return {log,result};
}

describe('批量入口全程点击轨迹', () => {
  it.each([
    ['reverse',['entry'],'ready'],['near',['entry'],'ready'],['delay',['entry'],'ready'],
    ['only',[],'entry_missing'],['duplicate',[],'ambiguous_entry'],['menu',['trigger','option'],'ready'],
    ['missing-controls',['entry'],'controls_missing'],['promo',['snooze','entry'],'ready'],
    ['late',['entry','snooze'],'ready'],['stuck',['snooze'],'promo_stuck'],['fee',[],'unknown_dialog'],
    ['skill-outer',['entry'],'ready'],['skill-inside',[],'entry_missing'],
    ['skill-more',[],'entry_missing'],['skill-no-bar',[],'entry_missing'],
    ['skill-duplicate',[],'ambiguous_entry'],
    ['remount',['entry'],'ready'],['unstable',[],'entry_missing'],
    ['badge-nested',['entry'],'ready'],['badge-incomplete',['entry'],'controls_missing'],
    ['badge-image',['entry'],'controls_missing'],['badge-duplicate',['entry'],'ambiguous_mode'],
  ] as const)('%s', async (name,clicks,reason) => {
    const {log,result} = await layout(name);
    expect(log).toEqual(clicks);
    expect(result.reason).toBe(reason);
    expect(result.ok).toBe(reason === 'ready');
  });
  it('已在新版视频模式时只读回查，不点击退出按钮', async () => {
    const {log,result} = await layout('badge-nested',true);
    expect(log).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe('视频时长菜单收起', () => {
  it.each([
    ['owned',true,2], ['closed',true,0], ['foreign',false,0], ['unfocused',false,0],
    ['wrong-duration',false,0], ['dialog',false,0], ['changed-after-close',false,2],
  ] as const)('%s', async (kind,ok,count) => {
    let open = kind !== 'closed';
    const keys: string[] = [];
    const element = { getClientRects: (): number[] => [1], closest: (): null => null };
    const slider = {
      ...element, focus: (): void => {}, contains: (): boolean => kind !== 'unfocused',
      getAttribute: (key: string): string | undefined => ({
        'aria-valuemin':'0', 'aria-valuemax':'11', 'aria-valuenow':kind === 'wrong-duration' ? '6' : '2',
      } as Record<string,string>)[key],
    };
    const menu = {...element, getAttribute: (): string => 'menu', contains: (): boolean => kind !== 'foreign'};
    const trigger = {
      ...element, get innerText(): string { return !open && kind === 'changed-after-close' ? '自动 · 10s' : '16:9 · 6s'; },
      getAttribute: (key: string): string => key === 'aria-expanded' ? String(open) : 'params',
    };
    const root = {...element, querySelectorAll: (): unknown[] => [trigger]};
    const document = {
      getElementById: (id: string): unknown => open && id === 'params' ? menu : null,
      querySelectorAll: (sel: string): unknown[] => {
        if (sel === '#input-engine-container') return [root];
        if (sel === '[role="slider"]') return open ? [slider] : [];
        return kind === 'dialog' ? [element] : [];
      },
    };
    const webview: WebviewHandle = {
      executeJavaScript: async (code: string): Promise<unknown> =>
        runInNewContext(code,{document,getComputedStyle: (): object => ({visibility:'visible'})}),
      getURL: (): string => '', loadURL: (): void => {},
      sendInputEvent: (event: Parameters<NonNullable<WebviewHandle['sendInputEvent']>>[0]): void => {
        if ('keyCode' in event) keys.push(event.type + ':' + event.keyCode);
        if (event.type === 'keyUp') open = false;
      },
    };
    expect(await closeVideoParamsMenu(webview,'16:9 · 6s',6)).toBe(ok);
    expect(keys).toEqual(count ? ['keyDown:Escape','keyUp:Escape'] : []);
  });
});

const accounts = Array.from({length:5},(_,i) => ({id:'account-'+i, name:'测试'+i, platform:'doubao',
  health:{availability:{state:'ready'},loginState:'ok'}} as Account));
const csv = '\uFEFFprompt,mode,model,duration,aspect_ratio,account,attachments,depends_on\r\n' +
  Array.from({length:12},(_,i) => '"测试,\n第'+i+'行",video,seedance-2.0-fast,5s,16:9,'+(i<5 ? accounts[i].name : '')+',样本.png,').join('\r\n');
function request(text: string, requestId = randomUUID() as string) {
  return {requestId, csvBase64:Buffer.from(text).toString('base64'),contentSha256:createHash('sha256').update(text).digest('hex'),dryRun:false};
}

it('真实回环服务 + Repository，12 行、5 账号、并发、3 失败、9 放行、重启和错误输入', async () => {
  const dir = mkdtempSync(join(tmpdir(),'studio-batch-'));
  const token = randomUUID();
  let stored: Task[] = [];
  const changed = vi.fn();
  const launch = async () => {
    const store = new TaskRepository({read:()=>structuredClone(stored),write:(_,data)=>{stored=structuredClone(data); return true;},
      defaultProjectId:()=> 'p',events:new TaskEventStream(),normalize:normalizeTasks});
    const service = new TaskService({store,defaultProjectId:()=> 'p'});
    const batches = new CsvBatches(service,()=>accounts,dir);
    const server = new LocalControlServer({
      batches,token,expiresAtMs:Date.now()+60000, listProjects:()=>[{id:'p'},{id:'q'}] as Project[],
      listAccounts:()=>accounts,listTasks:()=>store.read(),isRendererReady:()=>true,changed,
      assign:vi.fn(),dispatch:vi.fn(),downloadArtifact:vi.fn(),
    });
    const port = await server.start(0);
    const post = async (path:string,body:unknown,auth=token) => {
      const response = await fetch('http://127.0.0.1:'+port+'/v1/projects/'+path,{
        method:'POST',headers:{authorization:'Bearer '+auth},body:JSON.stringify(body),
      });
      return await response.json() as {code:string; rows:{assignment:string;taskId:string}[]; armedCount:number;batchId:string;row:number};
    };
    return {server,post,service};
  };
  let app = await launch();
  try {
    const path = 'p/imports/csv', spec = request(csv);
    expect((await app.post(path,spec,randomUUID())).code).toBe('UNAUTHORIZED');
    expect((await app.post('x/imports/csv',spec)).code).toBe('PROJECT_NOT_FOUND');
    expect((await app.post(path,request(csv))).row).toBe(1);
    writeFileSync(join(dir,'样本.png'),'fixture');
    expect((await app.post(path,request(csv.replace('样本.png','../样本.png')))).code).toBe('INVALID_ASSET');
    expect((await app.post(path,{...request(csv),contentSha256:'0'})).code).toBe('DIGEST_MISMATCH');
    expect((await app.post(path,request('prompt,depends_on\na,3\nb,2'))).code).toBe('INVALID_DEPENDENCY');
    expect((await app.post(path,{...spec,dryRun:true})).code).toBe('VALIDATED');
    expect(stored).toHaveLength(0);
    const [a,b] = await Promise.all([app.post(path,spec),app.post(path,spec)]);
    expect(a.code).toBe('IMPORTED');
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).not.toContain('样本');
    expect(stored).toHaveLength(12);
    expect(stored.every(t=>t.executionIntent==='hold')).toBe(true);
    expect(a.rows.map(r=>r.taskId)).toEqual(stored.map(t=>t.id));
    expect(a.rows.slice(0,5).map(r=>r.assignment)).toEqual(accounts.map(ac=>ac.id));
    expect(a.rows.every(r=>!!r.assignment)).toBe(true);
    expect((await app.post(path,request(csv))).code).toBe('DUPLICATE_BATCH');
    expect((await app.post(path,{...spec,assignPolicy:'preserve'})).code).toBe('REQUEST_ID_CONFLICT');
    for (const task of stored.slice(0,3)) app.service.updateStatus({taskId:task.id,status:'fail'});
    const arm = 'p/batches/'+a.batchId+'/arm', command = {requestId:randomUUID(),expectedCount:12};
    expect((await app.post(arm.replace('p/','q/'),{...command,requestId:randomUUID()})).code).toBe('BATCH_NOT_FOUND');
    const [r,s] = await Promise.all([app.post(arm,command),app.post(arm,command)]);
    expect(r).toEqual(s);
    expect(r.armedCount).toBe(9);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(stored.filter(t=>t.executionIntent==='armed')).toHaveLength(9);
    await app.server.stop();
    app = await launch();
    expect((await app.post(path,spec)).code).toBe('REUSED');
    expect((await app.post(arm,command)).armedCount).toBe(0);
    expect((await app.post(arm,{...command,requestId:randomUUID()})).armedCount).toBe(0);
    expect(stored).toHaveLength(12);
    expect(stored.slice(0,3).every(t=>t.status==='fail')).toBe(true);
  } finally {
    await app.server.stop();
    rmSync(join(dir,'样本.png'),{force:true});
    const {rmdirSync} = await import('node:fs');
    rmdirSync(dir);
  }
});

it('720p 参数尾、人工确认和自动确认均绑定原轮次，不能跨下一轮收片', () => {
  const ask = {role:'user',text:'生成视频：原文，16:9，6s，720p',videos:[]};
  const card = {role:'assistant',text:'视频生成参数确认 Seedance 2.0 Fast 时长：6秒 比例：16:9 确认后开始生成视频',videos:[]};
  const done = {role:'assistant',text:'你的视频生成好了',videos:['https://example.test/result.mp4']};
  const reply = {role:'user',text:'确认',videos:[]};
  const bound = [ask,card,reply,done];
  expect(resolveVideoArtifactInTurn(bound,'原文','6s','16:9').url).toBe(done.videos[0]);
  expect(resolveVideoArtifactInTurn(bound,'原文','4s','16:9').state).toBe('unknown');
  expect(resolveVideoArtifactInTurn(bound,'原文','6s','9:16').state).toBe('unknown');
  expect(resolveVideoArtifactInTurn([{...ask,text:ask.text+'改稿'},card,reply,done],'原文','6s','16:9').url).toBeUndefined();
  expect(resolveVideoArtifactInTurn([ask,card,reply,{...reply,text:'另一个视频'},done],'原文','6s','16:9').url).toBeUndefined();
  const now = new Date().toISOString(), conversationUrl='https://www.doubao.com/chat/test';
  const observation = createAcceptedObservationBinding({runId:'run',accountId:'a',conversationUrl,ownerId:'o',mode:'video',acceptedAt:now,
    evidence:{generationStarted:true,promptPublished:true,inputCleared:true,messageCount:2}});
  const t: Task = {id:'t',assignedAccountId:'a',mode:'video',status:'waiting_generation_confirmation',prompt:'原文',outputs:[],
    projectId:'p',result:null,createdAt:now,updatedAt:now,runtime:{runId:'run',attempt:1,stage:'waiting_generation_confirmation',message:'',startedAt:now,
      stageStartedAt:now,lastHeartbeatAt:now,submittedAt:now,estimatedQuotaUnits:2,conversationUrl,acceptanceObservation:observation,
      generationConfirmation:{detectedAt:now,marker:'parameter_confirmation',model:'Seedance 2.0 Fast',duration:'6秒',aspectRatio:'16:9'},
      input:{prompt:'原文',mode:'video',attachments:[],videoConfig:{model:'seedance-2.0-fast',duration:'6s',aspectRatio:'16:9'}}}};
  expect(eligibleGenerationReply(t,[ask,card])).toBe(true);
  expect(eligibleGenerationReply(t,[ask,{...card,videoCards:1}])).toBe(false);
  for (const extra of ['需付费','额度不足','需要素材授权','升级会员','Mini']) {
    expect(eligibleGenerationReply(t,[ask,{...card,text:card.text+extra}])).toBe(false);
  }
  expect(eligibleGenerationReply(t,[ask,card,reply])).toBe(false);
  expect(eligibleGenerationReply(t,[ask,card,reply,card])).toBe(false);
  let saved=[structuredClone(t)];
  const restart = (): TaskService => new TaskService({defaultProjectId:()=> 'p',store:{
    read:()=>normalizeTasks(saved,'p').data,replace:data=>{saved=structuredClone(data);return true;},
  }});
  const claim={runId:'run',generationReplyIntentAt:now};
  expect(restart().updateRuntime({taskId:'t',runtime:{...claim,runId:'wrong'}}).success).toBe(false);
  expect(restart().updateRuntime({taskId:'t',runtime:claim}).success).toBe(true);
  expect(restart().updateRuntime({taskId:'t',runtime:claim}).success).toBe(false);
  expect(eligibleGenerationReply(saved[0],[ask,card])).toBe(false);
});

it('独立参数卡只延续同模型、时长和比例的确认等待', () => {
  const card = classifyGenerationConfirmationText('视频生成参数确认 Seedance 2.0 Fast 时长：6 秒 比例：16:9');
  expect(samePendingConfirmation(card,{...card,duration:'6s'})).toBe(true);
  expect(samePendingConfirmation(card,{...card,state:'absent'})).toBe(false);
  expect(samePendingConfirmation(card,{...card,model:'Seedance 2.0 Mini'})).toBe(false);
  expect(samePendingConfirmation(card,{...card,duration:'15s'})).toBe(false);
  expect(samePendingConfirmation(card,{...card,aspectRatio:undefined})).toBe(false);
  expect(samePendingConfirmation(undefined,card)).toBe(false);
});

it('原回复只显示封面时只悬停唯一卡片，延后回读，不用画布或其他回复的视频', async () => {
  const conversation = 'https://www.doubao.com/chat/test';
  const media = 'https://example.test/original.mp4';
  const events: string[] = [];
  const card = {
    getClientRects: () => [1], closest: () => null, querySelector: () => null,
    dispatchEvent: (e: Event): void => { events.push(e.type); },
  };
  const row = (innerText: string, user: boolean, cover = false) => ({
    innerText, getClientRects: () => [1], closest: () => null, matches: () => user, querySelector: () => null,
    querySelectorAll: (selector: string) => {
      if (!cover) return [];
      if (selector.includes('block-video-')) return [card];
      return events.includes('mouseover') ? [{currentSrc:'blob:preview',src:media,querySelector:()=>null}] : [];
    },
  });
  const nodes = [row('生成视频：原文，16:9，6s，720p',true), row('视频生成参数确认',false),
    row('确认',true),row('本次生成将消耗每日免费额度',false), row('你的视频生成好了。',false,true)];
  const page = { location:{href:conversation}, document:{querySelectorAll:()=>nodes}, MouseEvent:Event, PointerEvent:Event };
  let changed = false;
  const view = {getURL:()=>conversation,executeJavaScript:async (program: string): Promise<unknown> => {
    if (changed && program.includes('dispatchEvent')) nodes.push(row('其他问题',true));
    return runInNewContext(program,page);
  }} as unknown as WebviewHandle;
  const task = {prompt:'原文',videoConfig:{duration:'6s',aspectRatio:'16:9'}} as Task;
  const observe = (owned: boolean) => observeBoundTurn(view,task,conversation,()=>owned);
  expect((await observe(false)).url).toBeUndefined();
  expect(events).toEqual([]);
  expect((await observe(true)).state).toBe('unknown');
  expect(events).toEqual(['pointerover','mouseover']);
  expect((await observe(true)).url).toBe(media);
  events.length = 0;
  changed = true;
  expect((await observe(true)).url).toBeUndefined();
  expect(events).toEqual([]);
});

it('多个封面、后续问题或重复确认不触发预览', () => {
  const ask = {role:'user',text:'测试',videos:[]};
  const done = {role:'assistant',text:'视频生成好了',videos:[],videoCards:1};
  const multi = {...done,videoCards:2,videos:['https://example.test/one.mp4']};
  for (const turns of [[ask,multi],[ask,done,done],[ask,done,{...ask,text:'新问题'}],
    [ask,{...done,text:'视频生成参数确认',videoCards:0},{...ask,text:'确认'},{...ask,text:'确认'},done]]) {
    expect(resolveVideoArtifactInTurn(turns,'测试')).toEqual({state:'unknown'});
  }
});

it('原会话确认后只关联同一轮视频，错运行、重复提示词和普通回答不绑定', async () => {
  const video = 'https://example.test/video.mp4';
  const ask = {role:'user',text:'样例提示',videos:[]};
  const confirm = {role:'assistant',text:'视频生成参数确认',videos:[]};
  const done = {role:'assistant',text:'你的视频生成好了',videos:[video]};
  expect(resolveVideoArtifactInTurn([ask,confirm],ask.text).state).toBe('confirmation');
  expect(resolveVideoArtifactInTurn([ask,confirm,{...ask,text:'确认'},done],ask.text).url).toBe(video);
  expect(resolveVideoArtifactInTurn([ask,{...ask,text:'新问题'},done],ask.text).url).toBeUndefined();
  expect(resolveVideoArtifactInTurn([ask,ask,done],ask.text).url).toBeUndefined();
  expect(resolveVideoArtifactInTurn([ask,{...done,text:'普通回答'}],ask.text).url).toBeUndefined();
  const conversationUrl = 'https://www.doubao.com/chat/test';
  const binding = createAcceptedObservationBinding({runId:'run1',accountId:'a',ownerId:'owner',conversationUrl,
    acceptedAt:new Date().toISOString(),mode:'video',evidence:{generationStarted:true,promptPublished:true,inputCleared:true,messageCount:1}});
  const t = {id:'t',projectId:'p',batchId:'b',assignedAccountId:'a',mode:'video',status:'waiting_generation_confirmation',
    runtime:{runId:'run1',conversationUrl,acceptanceObservation:binding}} as Task;
  const cmd = {commandId:'one',requestId:'request-1',taskId:'t',projectId:'p',batchId:'b',action:'reconcile' as const,runId:'run1'};
  const deps = {readTasks:async()=>[t],start:vi.fn(),retry:vi.fn(),getLastError:vi.fn(),updateStatus:vi.fn(),abortActive:vi.fn(),reconcile:vi.fn(()=>true)};
  expect((await handleControlCommand({...cmd,runId:'other'},deps)).code).toBe('RUN_MISMATCH');
  expect((await handleControlCommand(cmd,deps)).code).toBe('OBSERVING');
  const confirmCmd = {...cmd,action:'confirm-generation' as const};
  expect((await handleControlCommand(confirmCmd,deps)).code).toBe('MANUAL_REVIEW_REQUIRED');
  Object.assign(t.runtime!,{generationConfirmation:{},estimatedQuotaUnits:2});
  expect((await handleControlCommand(confirmCmd,deps)).code).toBe('CHECKING_CONFIRMATION');
  expect(deps.reconcile).toHaveBeenLastCalledWith('t','run1',true);
  t.runtime!.generationReplyIntentAt = new Date().toISOString();
  expect((await handleControlCommand(confirmCmd,deps)).code).toBe('MANUAL_REVIEW_REQUIRED');
  t.status = 'done';
  expect((await handleControlCommand(cmd,deps)).code).toBe('ALREADY_COMPLETED');
  expect(deps.reconcile).toHaveBeenCalledTimes(2);
  expect(deps.start).not.toHaveBeenCalled();
  expect(deps.retry).not.toHaveBeenCalled();
});

it('跨项目观察在重启后沿用原运行，禁止错账号、错会话和重复登记', () => {
  const now = new Date().toISOString();
  const conversationUrl = 'https://www.doubao.com/chat/original';
  const expectedObservation = {accountId:'a',runId:'run',conversationUrl};
  const observation = createAcceptedObservationBinding({...expectedObservation,ownerId:'o',mode:'video',acceptedAt:now,
    evidence:{generationStarted:true,promptPublished:true,inputCleared:true,messageCount:2}});
  let saved: Task[] = [{id:'t',projectId:'other',assignedAccountId:'a',mode:'video',status:'generating',prompt:'fixture',outputs:[],
    result:null,createdAt:now,updatedAt:now,runtime:{runId:'run',attempt:1,stage:'generating',message:'',startedAt:now,stageStartedAt:now,
      lastHeartbeatAt:now,submittedAt:now,conversationUrl,acceptanceObservation:observation,input:{prompt:'fixture',mode:'video',attachments:[]}}}];
  const restart = (): TaskService => new TaskService({defaultProjectId:()=> 'p',store:{
    read:()=>normalizeTasks(saved,'p').data,replace:data=>{saved=structuredClone(data);return true;},
  }});
  const service = restart();
  expect(service.recoverInterruptedTasks().success).toBe(true);
  expect(saved[0].status).toBe('manual_submission_observing');
  const done = {taskId:'t',status:'done' as const,outputs:['https://example.test/video.mp4'],expectedObservation};
  for (const change of [{runId:'different'},{accountId:'different'},{conversationUrl:conversationUrl+'2'}]) {
    expect(service.updateStatus({...done,expectedObservation:{...expectedObservation,...change}}).success).toBe(false);
  }
  expect(service.assign({taskId:'t',accountId:'other'}).success).toBe(false);
  expect(service.updateStatus(done).success).toBe(true);
  expect(restart().updateStatus(done).success).toBe(false);
  expect(saved[0].artifacts).toHaveLength(1);
  expect(saved[0].artifacts?.[0]).toMatchObject({runId:'run',conversationUrl});
  expect(saved[0].runtime?.acceptanceObservation?.outcome).toBe('completed');
});

it('旧手工批次同内容、无摘要也拒绝追加，账号重名、无额度和 Dola 不自动启动', () => {
  let saved: Task[] = [];
  const service = new TaskService({defaultProjectId:()=> 'p',store:{read:()=>structuredClone(saved),replace:data=>{saved=data;return true;}}});
  const ab = [...accounts,{...accounts[0],id:'other'},{...accounts[1],id:'dola',platform:'dola' as const}];
  ab[2] = {...ab[2],seedanceQuota:{date:'today',usedUnits:6,estimatedTotalUnits:6,exhausted:true,updatedAt:new Date().toISOString()}};
  const batches = new CsvBatches(service,()=>ab,tmpdir());
  const text = 'prompt,mode,account\nfoo,video,account-2\nbar,video,dola';
  expect(batches.import('p',request('prompt,mode,account\nfoo,video,测试0')).rows?.[0].reason).toBe('AMBIGUOUS_ACCOUNT');
  expect(saved.length).toBe(0);
  const before = service.importCsv({text,accounts:ab});
  expect(before.success).toBe(true);
  expect(batches.import('p',request(text)).code).toBe('DUPLICATE_BATCH');
  const result = batches.arm('p',String(saved[0].batchId),{requestId:randomUUID(),expectedCount:2});
  expect(result.armedCount).toBe(0);
  expect(result.rows?.map(r=>r.reason)).toEqual(['QUOTA_UNAVAILABLE','EXPLICIT_START_REQUIRED']);
});
