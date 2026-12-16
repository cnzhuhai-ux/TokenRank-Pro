import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { findUpstream } from '../sync/upstream.js';
import { DatabaseSync } from 'node:sqlite';

test('clean rebuild ignores current cursors, removes stale derived rows and the orphaned Codex key archive, preserves settings and poller data, and repeats identically', async t=>{
  const temp=mkdtempSync(join(tmpdir(),'rank-clean-test-'));t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const logs=join(temp,'sessions');mkdirSync(logs);const file=join(logs,'rollout-fixture.jsonl'), dbPath=join(temp,'copy.db');
  const root=[resolve(import.meta.dirname,'../../token-watcher'),resolve(import.meta.dirname,'../../../token-watcher'),findUpstream()?.root].find(d=>d&&existsSync(join(d,'src/store.js')));if(!root)return t.skip('no token-watcher');const {Store}=await import(pathToFileURL(join(root,'src/store.js')).href);const helper=resolve(import.meta.dirname,'../sync/rebuild-worker.js');
  const ts=Date.parse('2026-01-01T00:00:00Z'), usage=(i,o)=>({input_tokens:i,cached_input_tokens:0,output_tokens:o,total_tokens:i+o});
  const tok=(ms,total,last)=>({timestamp:new Date(ts+ms).toISOString(),type:'event_msg',payload:{type:'token_count',info:{total_token_usage:total,last_token_usage:last}}});
  writeFileSync(file,[{timestamp:new Date(ts).toISOString(),type:'session_meta',payload:{id:'fixture'}},tok(3000,usage(100,10),usage(100,10)),tok(9000,usage(130,15),usage(30,5))].map(JSON.stringify).join('\n')+'\n');
  const bytes=readFileSync(file), store=new Store(dbPath);
  store.insertEvent({ts,tool:'codex',total_tokens:9999,dedup_key:'orphan-legacy-row'});
  store.insertEvent({ts,tool:'cursor',total_tokens:7,dedup_key:'poller-history'});
  store.db.prepare('INSERT INTO settings VALUES(?,?)').run('keep-setting','"unchanged"');
  store.db.exec('CREATE TABLE IF NOT EXISTS codex_key_migration_backup (table_name TEXT NOT NULL, source_rowid INTEGER NOT NULL, row_json TEXT NOT NULL, PRIMARY KEY (table_name, source_rowid))');
  store.db.prepare('INSERT INTO codex_key_migration_backup VALUES(?,?,?)').run('events',1,'{"dedup_key":"codex:/old/path/rollout-fixture.jsonl:1"}');
  store.saveFile({path:file,tool:'codex',session_id:'rollout-fixture',size:bytes.length,mtime_ms:0,offset:bytes.length,state_json:'{"_v":4}'});store.close();
  const harness=join(temp,'harness.mjs');writeFileSync(harness,`import {SOURCES} from ${JSON.stringify(pathToFileURL(join(root,'src/config.js')).href)};
    const codex=SOURCES.find(s=>s.tool==='codex');SOURCES.splice(0,SOURCES.length,{...codex,roots:[process.argv[2]]});
    process.argv=[process.execPath,${JSON.stringify(helper)},${JSON.stringify(root)},${JSON.stringify(dbPath)}];
    await import(${JSON.stringify(pathToFileURL(helper).href)});`);
  const run=path=>spawnSync(process.execPath,['--no-warnings',harness,path],{encoding:'utf8'});
  const summarize=()=>{const db=new DatabaseSync(dbPath,{readOnly:true});try{return {rows:db.prepare('SELECT tool,total_tokens,dedup_key FROM events ORDER BY tool,ts').all(),setting:db.prepare('SELECT value FROM settings WHERE key=?').get('keep-setting').value,
    archive:db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='codex_key_migration_backup'").get().n}}finally{db.close()}};
  const first=run(logs);assert.equal(first.status,0,first.stderr);const after=summarize();
  assert.equal(after.rows.filter(r=>r.tool==='codex').reduce((sum,r)=>sum+r.total_tokens,0),145);
  assert.equal(after.rows.find(r=>r.tool==='cursor').total_tokens,7);assert.equal(after.setting,'"unchanged"');
  assert.ok(after.rows.every(r=>r.dedup_key!=='orphan-legacy-row'));assert.equal(after.archive,0);assert.deepEqual(readFileSync(file),bytes);
  assert.equal(run(logs).status,0);assert.deepEqual(summarize(),after);
  const missing=run(join(temp,'missing'));assert.equal(missing.status,1);assert.match(missing.stderr,/原始日志目录不可用/);
  assert.deepEqual(summarize(),after);
});
