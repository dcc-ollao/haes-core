#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RouterEngine } from '../dist/engine.js';
import { catalogSchema } from '../dist/schema.js';

const [action, taskId, remote, ref, commit] = process.argv.slice(2);
const codexHome=process.env.TASK_ROUTER_CODEX_HOME||process.env.CODEX_HOME||join(homedir(),'.codex');
if(action==='inventory') {
  const script=fileURLToPath(new URL('./worktree-inventory.py',import.meta.url));
  const result=spawnSync('python',['-B',script,'--codex-home',codexHome,...process.argv.slice(3)],{stdio:'inherit',windowsHide:true});
  process.exitCode=result.status??1;
} else {
  try {
    if(!['status','dry-run','apply'].includes(action) || !taskId || [remote,ref,commit].filter(Boolean).length%3!==0) {
      throw new Error('WORKTREE_USAGE');
    }
    const catalogPath=process.env.TASK_ROUTER_CATALOG_PATH||new URL('../config/runtime-catalog.json',import.meta.url);
    const catalog=catalogSchema.parse(JSON.parse(await readFile(catalogPath,'utf8')));
    const current=join(codexHome,'task-router','data-haes-v2');
    const previous=join(codexHome,'task-router','data-haes');
    const store=process.env.TASK_ROUTER_DATA_DIR||current;
    const previousDataDir=process.env.TASK_ROUTER_PREVIOUS_DATA_DIR||(!relative(current,store)?previous:undefined);
    const worktreeRoot=process.env.TASK_ROUTER_WORKTREE_ROOT;
    if(!isAbsolute(codexHome) || !isAbsolute(store) || (worktreeRoot && !isAbsolute(worktreeRoot)) ||
       (previousDataDir && (!isAbsolute(previousDataDir) || relative(previous,previousDataDir) || relative(current,store)))) {
      throw new Error('WORKTREE_CONFIGURATION_INVALID');
    }
    const router=new RouterEngine(store,catalog,{liveEnabled:false,billingApproved:false},fetch,{requireHaes:true,codexHome,previousDataDir,worktreeRoot});
    const answer=action==='status'?await router.call('worktree_status',{taskId}):
      await router.call('worktree_cleanup',{taskId,mode:action,...(remote?{publication:{remote,ref,commit}}:{})});
    console.log(JSON.stringify(answer,null,2));
    const reports=[answer.worktreeClosure,answer.previousTaskWorktreeClosure,...(answer.earlierTaskWorktreeClosures??[])];
    if(answer.uncheckedPreviousTaskId || reports.some(report=>report && report.state!=='clean'))process.exitCode=1;
  } catch(error) {
    console.error({error:/^WORKTREE_[A-Z_]+$/.test(error.message)?error.message:'WORKTREE_REQUEST_FAILED',
      usage:'inventory [options] | status TASK | dry-run TASK [REMOTE REF COMMIT] | apply TASK [REMOTE REF COMMIT]'});
    process.exitCode=1;
  }
}
