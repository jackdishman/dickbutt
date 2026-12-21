
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {ZeroAddress,ZeroHash} from 'ethers';
import {runCalculator} from '../../calculator/engine.js';
import {Journal} from '../../calculator/journal.js';
import {verifyPayoutHistory,checkPeriodBoundaries} from '../verify-history.js';
import {validatePeriodPolicy,loadPeriodPolicy,openKeeperState,failureDecision,recordPaymentFailures} from '../state.js';

const a='0x00000000000000000000000000000000000000aa',b='0x00000000000000000000000000000000000000bb',c='0x00000000000000000000000000000000000000cc';
// 100-second mock blocks; six-hour cadence is 216 blocks.
async function fixture(t,{periods=2,step=216}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'opus-history-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const stateDir=fs.mkdtempSync(path.join(os.tmpdir(),'opus-keeper-state-'));t.after(()=>fs.rmSync(stateDir,{recursive:true,force:true}));
 let tip=10,scans=0;
 const block=n=>({number:n,hash:'0x'+n.toString(16).padStart(64,'0'),timestamp:n*100});
 const provider={getBlock:async n=>block(n==='finalized'?tip:n)};
 const config={chainId:'31337',token:a,distributor:b,deployBlock:1,holderThresholdRaw:'50',payoutThresholdRaw:'1',curve:'linear',excluded:[ZeroAddress],batchSize:2,chunkSize:100,finalityTag:'finalized'};
 const events=[a,b].map((to,index)=>({blockNumber:1,index,args:{from:ZeroAddress,to,value:100n}}));
 const token={decimals:async()=>18,filters:{Transfer:()=>1},queryFilter:async(_f,from,to)=>{scans++;return events.filter(e=>e.blockNumber>=from&&e.blockNumber<=to);}};
 const distributor={nextRoundId:async()=>1n,availableForNextRound:async()=>100n,maxProposableTotal:async()=>50n,minPayout:async()=>1n,rewardToken:async()=>c,roundInfo:async()=>[ZeroHash,0n,0n,false,false],pending:async()=>[ZeroHash,0n,0n]};
 const rewardTokenFactory=()=>({decimals:async()=>8});
 const args={dir,provider,token,distributor,config,rewardTokenFactory};
 await runCalculator({...args,bootstrap:true});
 for(let i=1;i<periods;i++){tip+=step;await runCalculator(args);}
 const periodPolicy=validatePeriodPolicy({version:1,chainId:'31337',distributor:b,toleranceSeconds:3600,bootstrapBlock:10,firstPeriodBlock:null},config);
 return {...args,stateDir,periodPolicy,rows:new Journal(dir).entries(),scans:()=>scans,advance:n=>{tip+=n;}};
}

test('period policy must pin the chain, distributor, tolerance and exactly one first boundary',()=>{
 const config={chainId:'31337',distributor:b};
 const base={version:1,chainId:'31337',distributor:b,toleranceSeconds:3600,bootstrapBlock:10,firstPeriodBlock:null};
 assert.equal(validatePeriodPolicy(base,config).periodSeconds,21600);
 assert.throws(()=>validatePeriodPolicy({...base,bootstrapBlock:null},config),/exactly one/);
 assert.throws(()=>validatePeriodPolicy({...base,firstPeriodBlock:12},config),/exactly one/);
 assert.throws(()=>validatePeriodPolicy({...base,toleranceSeconds:10800},config),/half/);
 assert.throws(()=>validatePeriodPolicy({...base,chainId:'8453'},config),/chainId/);
 assert.throws(()=>validatePeriodPolicy({...base,distributor:a},config),/distributor/);
 assert.throws(()=>validatePeriodPolicy({...base,extra:1},config),/unknown/);
 assert.throws(()=>loadPeriodPolicy(null,config),/required/);
});

test('reviewed cadence accepts on-schedule periods and skipped slots, and rejects proposer-chosen windows',async t=>{
 const f=await fixture(t);
 assert.equal((await verifyPayoutHistory(f)).periods,2);
 const policy=f.periodPolicy;
 const clone=()=>structuredClone(f.rows);
 // A short window: period 2 ends one hour after period 1 instead of six.
 let rows=clone();rows[1].record.periodEndTs=rows[0].record.periodEndTs+3600;
 assert.throws(()=>checkPeriodBoundaries(rows,policy),/cadence/);
 // Bootstrap moved to a block the policy did not pin.
 rows=clone();rows[0].record.block.number=9;
 assert.throws(()=>checkPeriodBoundaries(rows,policy),/pins block 10/);
 // Bootstrap claimed after the first record.
 rows=clone();rows[1].record.bootstrap=true;
 assert.throws(()=>checkPeriodBoundaries(rows,policy),/only valid for the first period/);
 // Missing bootstrap when the policy requires one.
 rows=clone();rows[0].record.bootstrap=false;
 assert.throws(()=>checkPeriodBoundaries(rows,policy),/requires a bootstrap/);
 // Two periods inside one cadence slot.
 rows=clone();rows[1].record.periodEndTs=rows[0].record.periodEndTs+21600+7200;
 assert.throws(()=>checkPeriodBoundaries(rows,policy),/cadence|same cadence slot/);
 // Within tolerance is accepted.
 rows=clone();rows[1].record.periodEndTs+=1800;
 checkPeriodBoundaries(rows,policy);
});

test('a skipped calculator run (twelve-hour gap) stays on the cadence grid',async t=>{
 const f=await fixture(t,{periods:2});
 const rows=structuredClone(f.rows);
 rows[1].record.periodEndTs=rows[0].record.periodEndTs+2*21600;
 checkPeriodBoundaries(rows,f.periodPolicy);
});

test('verification without a reviewed period policy fails closed',async t=>{
 const f=await fixture(t);
 await assert.rejects(verifyPayoutHistory({...f,periodPolicy:null}),/period policy is required/);
});

test('keeper checkpoint replays only new periods and is ignored when the journal prefix changes',async t=>{
 const f=await fixture(t);
 const state=openKeeperState(f.stateDir);
 const first=await verifyPayoutHistory({...f,state});
 assert.deepEqual([first.replayed,first.cached],[2,0]);
 let before=f.scans();
 const second=await verifyPayoutHistory({...f,state});
 assert.deepEqual([second.replayed,second.cached],[0,2]);
 assert.equal(f.scans(),before,'cached periods are not rescanned');
 // Tampering with a checkpointed journal record invalidates the checkpoint and forces full replay,
 // which then detects the tampering.
 const tampered=structuredClone(f.rows);tampered[1].record.state.balances[c]='5';tampered[1].hash='0'.repeat(64);
 await assert.rejects(verifyPayoutHistory({...f,rows:tampered,state}),/independent payout calculation mismatch|journal/);
 // Corrupt keeper state stops verification instead of silently trusting the journal.
 fs.writeFileSync(path.join(f.stateDir,'verified-periods.json'),'{"data":{"version":1},"hash":"00"}');
 assert.throws(()=>openKeeperState(f.stateDir).read('verified-periods.json'),/integrity/);
});

test('payment failures back off exponentially and quarantine after the alert limit',()=>{
 const failures={};
 const alerts1=recordPaymentFailures(failures,'1',[a],1000);
 assert.equal(alerts1.length,0);
 assert.equal(failures['1:'+a].nextAttemptAt,1060);
 assert.deepEqual(failureDecision(failures['1:'+a],1030),{retry:false,backoff:true});
 assert.deepEqual(failureDecision(failures['1:'+a],1060),{retry:true});
 recordPaymentFailures(failures,'1',[a],1060);
 assert.equal(failures['1:'+a].nextAttemptAt,1060+120);
 for(let i=0;i<3;i++)recordPaymentFailures(failures,'1',[a],5000);
 assert.equal(failures['1:'+a].count,5);
 assert.deepEqual(failureDecision(failures['1:'+a],10**9),{retry:false,quarantined:true});
});
