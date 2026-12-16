import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RouterEngine } from '../dist/engine.js';
import { eligiblePrune, readWorktreeReceipt, verifyPublication, safeGit } from '../dist/worktree-lifecycle.js';
import { listGitWorktrees } from '../dist/worktree-git.js';
import { runNativeWorktree } from '../scripts/haes-native-worktree.mjs';
import { catalog, contract, evaluator, execution } from './fixtures.mjs';

const taskId='fixture';
const owner='01a2275a-c000-7000-8000-000000000002';
const call=(engine,name,args={})=>engine.call(name,{taskId,...args});
const missing=path=>assert.rejects(access(path),{code:'ENOENT'});
function git(cwd,...args) {
  return execFileSync('git',['-C',cwd,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
    '-c','commit.gpgsign=false','-c','core.hooksPath=NUL',...args],{encoding:'utf8'}).trim();
}

async function setup(t, beforeTask, afterCreate, withPrevious=false) {
  const home=await realpath(await mkdtemp(join(tmpdir(),'haes-wt-engine-')));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const repo=join(home,'repo'), remote=join(home,'remote'), data=join(home,'task-router','data-haes-v2');
  await mkdir(repo);
  git(repo,'init','-q','-b','main');
  await writeFile(join(repo,'original.txt'),'base\n');
  await writeFile(join(repo,'.gitignore'),'node_modules/\n');
  git(repo,'add','--all');git(repo,'commit','-qm','fixture');
  const head=git(repo,'rev-parse','HEAD');
  git(repo,'clone','-q','--bare','--shared',repo,remote);
  git(repo,'remote','add','origin',remote);
  const integration=beforeTask?.(repo,home) || repo;
  let active=false;
  const options={requireHaes:true,codexHome:home,worktreeRoot:join(home,'managed'),
    observeUser:async()=>({source:'local_transcript',threadId:owner,itemLine:1}),
    observeWorktreeOwner:()=>active?'ACTIVE':'CLEAR',
    observeOpenFiles:()=>({activity:'CLEAR',logicalBytes:123,allocatedBytes:4096}),
  };
  const restart=()=>new RouterEngine(data,catalog,{liveEnabled:false,billingApproved:false},fetch,options);
  const router=restart();
  const haes={worktree:integration,baseRevision:head};
  if(withPrevious)await router.call('create_task',{taskId:'previous',contract:contract({haes})});
  const created=await call(router,'create_task',{...(withPrevious?{previousTaskId:'previous'}:{}),
    contract:contract({version:withPrevious?2:1,haes,requiredReviews:[]})});
  afterCreate?.(repo,integration);
  await call(router,'register_evaluator',{evaluator});
  await call(router,'approve_scope',{contractHash:created.contractHash,approvalPhrase:created.approvalPhrase,userMessageRef:'native:'+owner});
  await call(router,'recommend_execution');
  await call(router,'reserve_capacity',{reservationId:'lead',agentId:'impl'});
  await call(router,'mark_spawn_attempt',{reservationId:'lead'});
  await call(router,'bind_reservation',{reservationId:'lead',observation:{status:'running',source:'caller_report',at:new Date().toISOString(),nativeRef:owner,evidenceRef:'fixture:spawn'}});
  await call(router,'register_execution',{execution:execution({nativeAgentRef:owner,effort:'xhigh'})});
  const publication={remote:'origin',ref:'refs/heads/main',commit:head};
  const allocate=async(id='checkout',artifactArea=false)=>(await call(router,'worktree_allocate',{worktreeId:id,agentId:'impl',artifactArea})).worktree;
  const seal=id=>call(router,'worktree_seal',{worktreeId:id});
  return {home,data,router,restart,repo,remote,head,allocate,seal,publication,setActive:value=>{active=value;}};
}

function cliStatus(home,id,action='status') {
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('TASK_ROUTER_')));
  const script=fileURLToPath(new URL('../scripts/haes-worktrees.mjs',import.meta.url));
  return spawnSync(process.execPath,[script,action,id],{encoding:'utf8',env:{...env,CODEX_HOME:home}});
}

test('external Git additions survive restart, appear without leases and never become cleanup targets',async t=>{
  const f=await setup(t,(repo,home)=>{git(repo,'worktree','add','--detach',join(home,'existing'));});
  const external=join(f.home,'external checkout');
  const initial=await call(f.router,'worktree_status');
  assert.equal(initial.worktreeClosure.state,'clean');
  git(f.repo,'worktree','add','--detach',external);
  git(f.repo,'worktree','lock',external);
  for(const [name,args] of [['worktree_status'],['routing_status'],['worktree_cleanup',{mode:'dry-run'}],
    ['worktree_cleanup',{mode:'apply',publication:f.publication}]]) {
    const result=await call(f.restart(),name,args);
    assert.deepEqual(result.worktrees??result.task.worktrees??[],[]);
    assert.equal(result.worktreeClosure.state,'pending');
    assert.deepEqual(result.worktreeClosure.unmanaged,[{path:external,branch:null,locked:true,prunable:false}]);
    await access(external);
  }
  const status=cliStatus(f.home,taskId);
  assert.equal(status.status,1,status.stderr);
  assert.equal(JSON.parse(status.stdout).worktreeClosure.unmanaged[0].path,external);
  await missing(join(f.home,'task-router','data-haes','state.json'));
  git(f.repo,'worktree','unlock',external);
  git(f.repo,'worktree','remove',external);
  assert.equal((await call(f.restart(),'worktree_status')).worktreeClosure.state,'clean');
  await access(join(f.home,'existing'));
});

test('handoff exposes the superseded task after restart without assigning its registrations to the successor',async t=>{
  const f=await setup(t);
  const held=join(f.home,'predecessor');
  git(f.repo,'worktree','add','--detach',held);
  const next=await f.router.call('create_task',{taskId:'next',previousTaskId:taskId,
    contract:contract({version:2,haes:{worktree:f.repo,baseRevision:f.head}})});
  assert.equal(next.previousTaskWorktreeClosure.taskId,taskId);
  assert.equal(next.previousTaskWorktreeClosure.unmanaged[0].path,held);
  const status=cliStatus(f.home,'next');
  assert.equal(status.status,1,status.stderr);
  const report=JSON.parse(status.stdout);
  assert.deepEqual(report.worktrees,[]);
  assert.equal(report.worktreeClosure.state,'clean');
  assert.equal(report.previousTaskWorktreeClosure.state,'pending');
  assert.equal((await call(f.restart(),'worktree_status')).worktreeClosure.unmanaged[0].path,held);
  await f.router.call('register_evaluator',{taskId:'next',evaluator});
  await f.router.call('approve_scope',{taskId:'next',contractHash:next.contractHash,
    approvalPhrase:next.approvalPhrase,userMessageRef:'native:'+owner});
  for(const mode of ['dry-run','apply']) {
    const result=cliStatus(f.home,'next',mode);
    assert.equal(result.status,1,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).previousTaskWorktreeClosure,report.previousTaskWorktreeClosure);
    await access(held);
  }
  const third=await f.router.call('create_task',{taskId:'third',previousTaskId:'next',
    contract:contract({version:3,haes:{worktree:f.repo,baseRevision:f.head}})});
  assert.equal(third.previousTaskWorktreeClosure.state,'clean');
  assert.deepEqual(third.earlierTaskWorktreeClosures,[report.previousTaskWorktreeClosure]);
  assert.equal(cliStatus(f.home,'third').status,1);
  git(f.repo,'worktree','remove',held);
  assert.equal(cliStatus(f.home,'third').status,0);
});

test('the original checkout baseline covers a temporary integration root created before the contract',async t=>{
  let args;
  const f=await setup(t,(repo,home)=>{
    args=['--root',repo,'--baseline',join(home,'before.json')];
    runNativeWorktree(['baseline',...args]);
    const linked=join(home,'integration');
    git(repo,'worktree','add','--detach',linked);
    return linked;
  });
  assert.equal((await call(f.restart(),'worktree_status')).worktreeClosure.state,'clean');
  const independent=runNativeWorktree(['status',...args]).worktreeClosure;
  assert.equal(independent.state,'pending');
  assert.equal(independent.unmanaged[0].path,join(f.home,'integration'));
});

test('receipt uses the legacy strict event shape and cannot be substituted, corrupted or reused after interruption',async t=>{
  const f=await setup(t);
  const {task}=await call(f.router,'routing_status');
  assert.equal(Object.hasOwn(task,'worktreeBaseline'),false);
  const [event]=task.events.filter(e=>e.action==='worktree_baseline_v1');
  assert.deepEqual(Object.keys(event).sort(),['action','at','signature','state']);
  assert.match(event.signature,/^[0-9a-f]{64}$/);
  const file=join(f.data,'worktree-baselines-v1',event.signature+'.json');
  assert.equal(JSON.parse(await readFile(file,'utf8')).initialContractHash,task.approval.hash);
  assert.equal(readWorktreeReceipt(f.data,'another',event.signature),undefined);
  assert.equal(readWorktreeReceipt(f.data,taskId,'../state'),undefined);
  await writeFile(file,'{}');
  assert.equal((await call(f.restart(),'worktree_status')).worktreeClosure.reason,'baseline_unavailable');
  await rm(file);
  assert.equal((await call(f.restart(),'worktree_status')).worktreeClosure.state,'unknown');
});

test('a failed initial inventory never inherits legacy cleanup permissions after the repository returns',async t=>{
  const f=await setup(t,(_repo,home)=>join(home,'late-root'),
    (repo,integration)=>git(repo,'worktree','add','--detach',integration));
  const managed=await f.allocate();
  await f.seal('checkout');
  const preview=await call(f.restart(),'worktree_cleanup',{mode:'dry-run',publication:f.publication});
  assert.equal(preview.worktreeClosure.state,'unknown');
  assert.equal(preview.worktrees[0].reason,'baseline_unavailable');
  await assert.rejects(call(f.restart(),'worktree_cleanup',{mode:'apply',publication:f.publication}),
    {code:'WORKTREE_INVENTORY_UNAVAILABLE'});
  await access(managed.path);
  assert.equal((await call(f.restart(),'worktree_status')).worktrees[0].publication,undefined);
});

test('legacy ledgers and unavailable inventories cannot certify a clean close',async t=>{
  const f=await setup(t);
  await f.router.store.transact(undefined,db=>{
    db.tasks[taskId].events=db.tasks[taskId].events.filter(e=>e.action!=='worktree_baseline_v1');
    return db;
  });
  const linked=join(f.home,'unattributed');
  git(f.repo,'worktree','add','--detach',linked);
  const {worktreeClosure}=await call(f.restart(),'worktree_cleanup',{mode:'apply'});
  assert.equal(worktreeClosure.state,'unknown');
  assert.equal(worktreeClosure.reason,'baseline_unavailable');
  assert.equal(worktreeClosure.unmanaged[0].path,linked);
  await rename(f.repo,join(f.home,'moved'));
  assert.equal((await call(f.restart(),'worktree_status')).worktreeClosure.reason,'inventory_unavailable');
});

test('missing and replaced roots stop cleanup before publication checks while preserving lease diagnostics',async t=>{
  const f=await setup(t);
  const managed=await f.allocate();
  await f.seal('checkout');
  await rename(f.repo,join(f.home,'original'));
  for(const [reason,code] of [['inventory_unavailable','WORKTREE_INVENTORY_UNAVAILABLE'],['repository_changed','WORKTREE_REPOSITORY_CHANGED']]) {
    if(reason==='repository_changed') {
      await mkdir(f.repo);
      git(f.repo,'init','-q','-b','main');
      git(f.repo,'commit','--allow-empty','-qm','replacement');
    }
    const preview=await call(f.restart(),'worktree_cleanup',{mode:'dry-run',publication:f.publication});
    assert.equal(preview.worktreeClosure.state,'unknown');
    assert.equal(preview.worktreeClosure.reason,reason);
    assert.equal(preview.worktreeClosure.pendingManaged[0].path,managed.path);
    assert.equal(preview.worktrees[0].classification,'UNKNOWN');
    assert.equal(preview.worktrees[0].reason,reason);
    await assert.rejects(call(f.restart(),'worktree_cleanup',{mode:'apply',publication:f.publication}),{code});
    await access(managed.path);
  }
});

test('verified local remote, dry-run, cleanup of Git worktree and owned artifacts, and idempotent restart',async t=>{
  const f=await setup(t,undefined,undefined,true);
  const checkout=await f.allocate('build',true);
  const retry=await f.allocate('build',true);
  assert.equal(checkout.path,retry.path);
  await writeFile(join(checkout.artifactPath,'generated.bin'),'artifact');
  await f.seal('build');
  const preview=await call(f.router,'worktree_cleanup',{mode:'dry-run',publication:f.publication});
  assert.equal(preview.worktrees[0].classification,'SAFE_TO_REMOVE');
  assert.equal(preview.worktreeClosure.state,'pending');
  assert.equal(preview.worktreeClosure.pendingManaged[0].cleanup,'sealed');
  assert.equal(preview.previousTaskWorktreeClosure.state,'pending');
  assert.deepEqual(preview.worktreeClosure.unmanaged,[]);
  await access(checkout.path);
  const cleaned=await call(f.restart(),'worktree_cleanup',{mode:'apply',publication:f.publication});
  assert.equal(cleaned.worktrees[0].cleanup,'removed');
  assert.equal(cleaned.worktreeClosure.state,'clean');
  assert.equal(cleaned.previousTaskWorktreeClosure.state,'clean');
  assert.deepEqual(cleaned.previousTaskWorktreeClosure,(await call(f.restart(),'worktree_status')).previousTaskWorktreeClosure);
  await missing(checkout.path); await missing(checkout.artifactPath);await access(f.repo);
  assert.ok(!git(f.repo,'worktree','list','--porcelain').includes(checkout.path.replaceAll('\\','/')));
  assert.equal((await call(f.restart(),'worktree_cleanup',{mode:'apply'})).worktrees[0].reason,'already_removed');
  assert.equal(git(f.repo,'rev-parse',`refs/haes/published-worktrees/${f.head}`),f.head);
  git(f.repo,'worktree','add','--detach',checkout.path);
  const reused=await call(f.restart(),'worktree_cleanup',{mode:'apply',publication:f.publication});
  assert.equal(reused.worktreeClosure.unmanaged[0].path,checkout.path);
  await access(checkout.path);
});

test('active and ignored-file worktrees are retained; an observed push survives restart',async t=>{
  const f=await setup(t);
  const checkout=await f.allocate('held');
  await f.seal('held');
  f.setActive(true);
  const blocked=await call(f.router,'worktree_cleanup',{mode:'apply',publication:f.publication});
  assert.equal(blocked.worktrees[0].classification,'ACTIVE');
  assert.equal((await call(f.restart(),'worktree_status')).worktrees[0].publication.commit,f.head);
  await mkdir(join(checkout.path,'node_modules'));
  await writeFile(join(checkout.path,'node_modules','preserve.txt'),'local data');
  f.setActive(false);
  const checked=await call(f.restart(),'worktree_cleanup',{mode:'apply'});
  assert.equal(checked.worktrees[0].classification,'DIRTY_WORKTREE');
  await access(join(checkout.path,'node_modules','preserve.txt'));
});

test('a claimed but unverified remote ref leaves the checkout intact',async t=>{
  const f=await setup(t);
  const checkout=await f.allocate();
  await f.seal('checkout');
  const refused=await call(f.router,'worktree_cleanup',{mode:'apply',publication:{...f.publication,ref:'refs/heads/absent'}});
  assert.equal(refused.worktrees[0].classification,'UNKNOWN');
  assert.equal(refused.worktrees[0].reason,'remote_publication_unverified');
  await access(checkout.path);
});

test('restart completes the cleanup journal after the Git removal happened before the store commit',async t=>{
  const f=await setup(t);
  const checkout=await f.allocate('resume',true);
  await writeFile(join(checkout.artifactPath,'cache.txt'),'generated');
  await f.seal('resume');
  const proof=verifyPublication(f.repo,f.publication);
  await f.router.store.transact(undefined,db=>{
    const record=db.tasks[taskId].worktrees[0];
    record.cleanup='removing';record.publication=proof;record.integration='included_in_published_tip';
    return db;
  });
  safeGit(f.repo,['worktree','remove','--',checkout.path]);
  const recovered=await call(f.restart(),'worktree_cleanup',{mode:'apply'});
  assert.equal(recovered.worktrees[0].reason,'resume_cleanup');
  assert.equal(recovered.worktrees[0].cleanup,'removed');
  await missing(checkout.artifactPath);
});

test('restart revalidates different saved publication receipts for two sealed worktrees',async t=>{
  const f=await setup(t);
  const first=await f.allocate('first');
  const second=await f.allocate('second');
  await f.seal('first');await f.seal('second');
  git(f.remote,'update-ref','refs/heads/second',f.head);
  const proofs=[verifyPublication(f.repo,f.publication),verifyPublication(f.repo,{...f.publication,ref:'refs/heads/second'})];
  await f.router.store.transact(undefined,db=>{
    db.tasks[taskId].worktrees.forEach((record,index)=>{record.publication=proofs[index];});
    return db;
  });
  const applied=await call(f.restart(),'worktree_cleanup',{mode:'apply'});
  assert.deepEqual(applied.worktrees.map(item=>item.cleanup),['removed','removed']);
  await missing(first.path);await missing(second.path);
});

test('prune preserves unrelated stale metadata and accepts an exact journaled orphan',async t=>{
  const f=await setup(t);
  const known=await f.allocate('prune');
  const unrelated=join(await realpath(f.repo),'..','unrelated');
  git(f.repo,'worktree','add','--detach','--',unrelated,f.head);
  const common=await realpath(join(f.repo,'.git','worktrees'));
  const strayAdmin=join(common,'unrelated');
  // Simulate an interrupted external removal exclusively inside this test fixture.
  await rm(known.path,{recursive:true,force:true});
  await rm(unrelated,{recursive:true,force:true});
  assert.equal(eligiblePrune(f.repo,[{path:known.path,gitDir:known.gitDir}]),false);
  await access(strayAdmin);
  assert.equal(listGitWorktrees(f.repo).filter(item=>item.prunable).length,2);
  assert.equal(eligiblePrune(f.repo,[{path:known.path,gitDir:known.gitDir},{path:unrelated,gitDir:strayAdmin}]),true);
  assert.equal(listGitWorktrees(f.repo).length,1);
});
