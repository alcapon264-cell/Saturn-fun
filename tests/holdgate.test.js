import test from 'node:test';
import assert from 'node:assert/strict';
import { createHoldGate } from '../lib/holdgate.js';
const MINT='DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', W1='5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPG', HASH='Zq9XkT3mWpR8sJ2nLb4vYc6dHf1gEa5uNt7oPi3kMw2Q';
function mkFetch({amt=0,px=0.00002,mintOwner='TokenkegQfeZyiNwAJbNbGQPXZtc2CjdBTD5hctDA'}={}){return async(url,opt)=>{
 if(String(url).includes('jup.ag'))return{json:async()=>({[MINT]:{usdPrice:px}})};
 if(String(url).includes('dexscreener'))return{json:async()=>[]};
 const b=JSON.parse(opt.body);
 if(b.method==='getAccountInfo')return{json:async()=>({result:{value:b.params[0]===MINT?{owner:mintOwner}:null}})};
 if(b.method==='getTokenAccountsByOwner')return{json:async()=>({result:{value:[{account:{data:{parsed:{info:{tokenAmount:{uiAmountString:String(amt)}}}}}}]}})};
 return{json:async()=>({result:null})}}}
test('blocks a token room below $2',async()=>{const g=createHoldGate({rpcUrl:'x',fetchImpl:mkFetch({amt:50000}),linkedWallets:async()=>[W1]});const r=await g('u1',MINT);assert.equal(r.ok,false)});
test('allows a token room at $2 or more',async()=>{const g=createHoldGate({rpcUrl:'x',fetchImpl:mkFetch({amt:100000}),linkedWallets:async()=>[W1]});const r=await g('u1',MINT);assert.equal(r.ok,true)});
test('no wallet = blocked',async()=>{const g=createHoldGate({rpcUrl:'x',fetchImpl:mkFetch({amt:1e9}),linkedWallets:async()=>[]});assert.equal((await g('u1',MINT)).ok,false)});
test('rooms that are not mint accounts are left alone',async()=>{const g=createHoldGate({rpcUrl:'x',fetchImpl:mkFetch(),linkedWallets:async()=>[W1]});assert.equal((await g('u1',HASH)).ok,true);assert.equal((await g('u1','eth_0x'+'a'.repeat(40))).ok,true)});
