import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {STYLES, THEMES, TAKEOVER_MOTIONS, DEFAULT_TAKEOVER_MOTION, styleOf, normalizeStyle, normalizeTakeoverMotion, takeoverMotionOf} from '../src/themes.js';
import {Store} from '../src/state.js';

test('only deep black and inverse capsule are offered; ambient themes retained',()=>{
  assert.deepEqual(STYLES.map(s=>[s.id,s.name]),[['orb','深黑'],['inverse','反白']]);
  assert.deepEqual(THEMES.map(t=>t.id),['brand','graphite']);
  const store=new Store();
  assert.equal(store.styleId,'orb');
  for(const old of ['wave','mark']){
    assert.equal(store.setStyle('inverse'),true);
    assert.equal(store.setStyle(old),true);
    assert.equal(store.styleId,'orb');assert.equal(styleOf(old).id,'orb');
    assert.equal(normalizeStyle(old),'orb');
  }
  assert.equal(store.setStyle('inverse'),true);
  for(const bad of [null,undefined,'',{} ,'unknown']) assert.equal(store.setStyle(bad),false);
  assert.equal(store.styleId,'inverse');
});
test('takeoverMotion defaults to fade and preserves droplet as selectable option',()=>{
  assert.deepEqual(TAKEOVER_MOTIONS.map(m=>[m.id,m.name]),[['fade','简洁渐隐'],['droplet','水滴形变']]);
  assert.equal(DEFAULT_TAKEOVER_MOTION,'fade');
  assert.equal(normalizeTakeoverMotion('fade'),'fade');
  assert.equal(normalizeTakeoverMotion('droplet'),'droplet');
  assert.equal(normalizeTakeoverMotion('unknown'),null);
  assert.equal(takeoverMotionOf('invalid').id,'fade');
  const store=new Store();
  assert.equal(store.takeoverMotion,'fade');
  assert.equal(store.summary().takeoverMotion,'fade');
  assert.equal(store.setTakeoverMotion('invalid'),false);
  assert.equal(store.takeoverMotion,'fade');
  assert.equal(store.setTakeoverMotion('droplet'),true);
  assert.equal(store.summary().takeoverMotion,'droplet');
  assert.equal(store.setTakeoverMotion('fade'),true);
  assert.equal(store.takeoverMotion,'fade');
});
test('actual client preview retains both shell states and uses dark storm clouds only for inverse',()=>{
  const src=readFileSync(fileURLToPath(new URL('../client/client.js',import.meta.url)),'utf8');
  const match=src.match(/function mistToneOf\(inverse, ended\) \{[\s\S]*?\n    \}/);
  assert.ok(match);
  const tone=Function('return ('+match[0]+')')();
  assert.deepEqual(tone(true,false), {far:[104,111,123],near:[52,58,68],rim:[135,143,155],farOp:.22,nearOp:.32,nearBOp:.26,rimOp:.18});
  assert.deepEqual(tone(true,true), {far:[112,98,105],near:[59,50,56],rim:[179,102,110],farOp:.22,nearOp:.30,nearBOp:.24,rimOp:.18});
  assert.deepEqual(tone(false,false),{far:[216,230,248],near:[242,248,255],rim:[226,238,252],farOp:.34,nearOp:.24,nearBOp:.20,rimOp:.30});
  assert.deepEqual(tone(false,true),{far:[255,116,120],near:[255,196,198],rim:[255,98,102],farOp:.32,nearOp:.22,nearBOp:.18,rimOp:.3});
  assert.ok(!/dsh-uia-pill-(?:chip|bars?)(?:[{'"]|$)|dsh-uia-bar\{|styleId === '(?:wave|mark)'|tone === 'chip'/.test(src));
  assert.ok(src.includes("filter((s) => s.id === 'orb' || s.id === 'inverse')"));
});

