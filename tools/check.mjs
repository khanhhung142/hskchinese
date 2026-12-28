#!/usr/bin/env node
// Formats data/vocab.json, validates it, then syncs audio/ (one mp3 per word and sentence, plus audio/en/ per English gloss and translation).
// Usage: node tools/check.mjs [--no-audio]
import { readFile, writeFile, readdir, unlink, mkdir, access } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { normalize } from '../js/pinyin.js';
import { parseToken, isPunct, sentenceText, fromEnglish, sameWord } from '../js/quiz.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data/vocab.json');
const ENGLISH = path.join(ROOT, 'data/english.json');
const CHINEXT = path.join(ROOT, 'data/chinext.json');
const AUDIO = path.join(ROOT, 'audio');
const CEDICT_GZ = path.join(ROOT, 'tools/.cache/cedict.txt.gz');
const CEDICT_URL = 'https://www.mdbg.net/chinese/export/cedict/cedict_1_0_ts_utf-8_mdbg.txt.gz';
const VOICE = 'zh-CN-XiaoxiaoNeural';
const VOICE_EN = 'en-US-AriaNeural';
const VOICE_VI = 'vi-VN-HoaiMyNeural';

/** CC-CEDICT text -> Map(simplified -> Set(normalized pinyin)). */
export function parseCedict(text) {
  const map = new Map();
  for (const line of text.split('\n')) {
    const m = /^\S+ (\S+) \[([^\]]+)\]/.exec(line);
    if (!m) continue;
    if (!map.has(m[1])) map.set(m[1], new Set());
    map.get(m[1]).add(normalize(m[2]));
    // Variant readings live in the definition, e.g. 谁 [shei2] /.../also pr. [shui2]/
    for (const v of line.matchAll(/also pr\. \[([^\]]+)\]/g)) map.get(m[1]).add(normalize(v[1]));
  }
  return map;
}

/** Readings of a word: whole-word entries plus every per-character combination. */
function readingsFor(hanzi, cedict) {
  const out = new Set(cedict.get(hanzi) ?? []);
  const chars = [...hanzi];
  if (chars.length > 1) {
    let combos = [''];
    for (const c of chars) {
      const rs = [...(cedict.get(c) ?? [])];
      combos = combos.flatMap((pre) => rs.map((r) => pre + r)).slice(0, 4096);
    }
    combos.forEach((c) => out.add(c));
  }
  return out;
}

export function validate(data, cedict) {
  const errors = [];
  const err = (where, msg) => errors.push(`${where}: ${msg}`);
  const lessonIds = new Set();
  for (const l of data.lessons ?? []) {
    if (!Number.isInteger(l.id) || lessonIds.has(l.id)) err(`lesson ${l.id}`, 'id must be a unique integer');
    if (typeof l.title !== 'string' || !l.title) err(`lesson ${l.id}`, 'title required');
    if (l.id > 0 && !/^\d{4}-\d{2}-\d{2}$/.test(l.date ?? '')) err(`lesson ${l.id}`, 'date must be YYYY-MM-DD');
    lessonIds.add(l.id);
  }

  const words = new Map();
  for (const w of data.words ?? []) {
    const at = `word ${w.hanzi}`;
    if (typeof w.hanzi !== 'string' || !/^\p{Script=Han}+$/u.test(w.hanzi)) { err(at, 'hanzi must be Chinese characters only'); continue; }
    if (words.has(w.hanzi)) err(at, 'duplicate word (merge meanings/pinyin into one entry)');
    words.set(w.hanzi, w);
    if (!lessonIds.has(w.lesson)) err(at, `lesson ${w.lesson} does not exist`);
    if (!Array.isArray(w.meanings) || !w.meanings.length || w.meanings.some((m) => typeof m !== 'string' || !m)) err(at, 'meanings must be a non-empty array of strings');
    if (typeof w.en !== 'string' || !w.en) err(at, 'en gloss required');
    else if (w.en.includes('/')) err(at, 'en gloss must not contain "/" (it names an audio file); use a comma');
    if (!Array.isArray(w.pinyin) || !w.pinyin.length) { err(at, 'pinyin must be a non-empty array'); continue; }
    const known = readingsFor(w.hanzi, cedict);
    for (const p of w.pinyin) {
      if (/\d/.test(p)) err(at, `pinyin "${p}" must use tone marks, not numbers`);
      else if (known.size && !known.has(normalize(p))) err(at, `pinyin "${p}" not in CC-CEDICT (known: ${[...cedict.get(w.hanzi) ?? []].join(', ') || 'per-char only'})`);
      else if (!known.size) err(at, 'not found in CC-CEDICT, check the characters');
    }
  }

  const ids = new Set();
  const texts = new Set();
  for (const s of data.sentences ?? []) {
    const at = `sentence ${s.id}`;
    if (typeof s.id !== 'string' || ids.has(s.id)) err(at, 'id must be a unique string');
    ids.add(s.id);
    if (!lessonIds.has(s.lesson)) err(at, `lesson ${s.lesson} does not exist`);
    if (typeof s.vi !== 'string' || !s.vi) err(at, 'vi translation required');
    if (typeof s.en !== 'string' || !s.en) err(at, 'en translation required');
    else if (s.en.includes('/')) err(at, 'en translation must not contain "/" (it names an audio file)');
    if (!Array.isArray(s.tokens) || !s.tokens.some((t) => !isPunct(t))) { err(at, 'tokens must contain words'); continue; }
    const text = sentenceText(s);
    if (texts.has(text)) err(at, `duplicate sentence ${text}`);
    texts.add(text);
    for (const t of s.tokens) {
      const { h, p } = parseToken(t);
      if (isPunct(h)) continue;
      const w = words.get(h);
      if (!w) { err(at, `token "${h}" is not in the word list (split it into known words, or add it as a word)`); continue; }
      if (p && !w.pinyin.some((wp) => normalize(wp) === normalize(p))) err(at, `token "${t}" reading must be one of ${w.pinyin.join(', ')}`);
    }
    const focus = words.get(s.focus);
    if (!focus) err(at, `focus "${s.focus}" is not a word`);
    else {
      if (!s.tokens.some((t) => parseToken(t).h === s.focus)) err(at, `focus "${s.focus}" must appear as a token`);
      if (!Number.isInteger(s.sense) || s.sense < 0 || s.sense >= focus.meanings.length) err(at, `sense must index ${s.focus}.meanings (0..${focus.meanings.length - 1})`);
    }
  }
  return errors;
}

/** data/english.json: lessons {id, date, title}, words {word, ipa?, meanings, lesson}, sentences {id, text, vi, focus, lesson}. */
export function validateEnglish(raw) {
  const errors = [];
  const err = (where, msg) => errors.push(`english ${where}: ${msg}`);
  const lessonIds = new Set();
  for (const l of raw.lessons ?? []) {
    if (!Number.isInteger(l.id) || lessonIds.has(l.id)) err(`lesson ${l.id}`, 'id must be a unique integer');
    if (typeof l.title !== 'string' || !l.title) err(`lesson ${l.id}`, 'title required');
    lessonIds.add(l.id);
  }
  const seen = new Set();
  for (const w of raw.words ?? []) {
    const at = `word ${w.word}`;
    if (typeof w.word !== 'string' || !/^[A-Za-z][A-Za-z '’-]*$/.test(w.word)) { err(at, 'word must be English letters (spaces, apostrophes, hyphens allowed)'); continue; }
    if (seen.has(w.word.toLowerCase())) err(at, 'duplicate word');
    seen.add(w.word.toLowerCase());
    if (!lessonIds.has(w.lesson)) err(at, `lesson ${w.lesson} does not exist`);
    if (!Array.isArray(w.meanings) || !w.meanings.length || w.meanings.some((m) => typeof m !== 'string' || !m)) err(at, 'meanings must be a non-empty array of strings');
    if (w.word.includes('/')) err(at, 'no "/" (it names an audio file)');
    if (typeof w.zh !== 'string' || !w.zh) err(at, 'zh (Chinese gloss) required');
  }
  const ids = new Set();
  const texts = new Set();
  const { sentences } = fromEnglish({ lessons: [], words: raw.words ?? [], sentences: raw.sentences ?? [] });
  for (const s of sentences) {
    const at = `sentence ${s.id}`;
    if (typeof s.id !== 'string' || ids.has(s.id)) err(at, 'id must be a unique string');
    ids.add(s.id);
    if (!lessonIds.has(s.lesson)) err(at, `lesson ${s.lesson} does not exist`);
    if (typeof s.text !== 'string' || !s.text || s.text.includes('/')) { err(at, 'text required, no "/"'); continue; }
    if (texts.has(s.text)) err(at, `duplicate sentence ${s.text}`);
    texts.add(s.text);
    if (typeof s.vi !== 'string' || !s.vi) err(at, 'vi translation required');
    if (typeof s.zhm !== 'string' || !s.zhm) err(at, 'zh (Chinese translation) required');
    if (!seen.has(String(s.focus).toLowerCase())) err(at, `focus "${s.focus}" is not a word`);
    else if (!s.tokens.some((t) => sameWord(t, s.focus))) err(at, `focus "${s.focus}" must appear in the text as a whole word`);
  }
  return errors;
}

/** Canonical layout: one record per line, so git diffs stay readable. */
export function format(data) {
  const arr = (xs) => '[\n' + xs.map((x) => '  ' + JSON.stringify(x)).join(',\n') + '\n]';
  return '{\n' + ['lessons', 'words', 'sentences'].map((k) => `"${k}": ${arr(data[k] ?? [])}`).join(',\n') + '\n}\n';
}

async function loadCedict() {
  try {
    await access(CEDICT_GZ);
  } catch {
    console.log('Downloading CC-CEDICT...');
    const res = await fetch(CEDICT_URL);
    if (!res.ok) throw new Error(`CC-CEDICT download failed: ${res.status}`);
    await mkdir(path.dirname(CEDICT_GZ), { recursive: true });
    await writeFile(CEDICT_GZ, Buffer.from(await res.arrayBuffer()));
  }
  return parseCedict(gunzipSync(await readFile(CEDICT_GZ)).toString('utf8'));
}

/** data/chinext.json (Chinext Education: class sentences, hand-written by Hermes): shape checks only. */
export function validateChinext(cx) {
  const errors = [], ids = new Set();
  for (const l of cx.lessons ?? []) {
    if (l.yt && !/^[\w-]{11}$/.test(l.yt)) errors.push(`chinext lesson ${l.id}: yt = YouTube video id`);
    if (!Number.isInteger(l.id) || !l.title || !Array.isArray(l.items) || !l.items.length) errors.push(`chinext lesson ${l.id}: id, title, items required`);
    for (const x of l.items ?? []) {
      const at = `chinext ${x.id}`;
      if (typeof x.id !== 'string' || ids.has(x.id)) errors.push(`${at}: id must be unique`);
      ids.add(x.id);
      if (!/^[\p{Script=Han}，。？！]+$/u.test(x.zh ?? '')) errors.push(`${at}: zh must be Han + ，。？！`);
      if (!x.py || !x.vi || !x.en) errors.push(`${at}: py, vi and en required`);
      if (/[\/()（）]/.test(x.en ?? '')) errors.push(`${at}: en = translation only, no / or brackets`);
      if (x.t != null && (!Number.isInteger(x.t) || x.t < 0)) errors.push(`${at}: t = seconds into the video`);
      if (x.t != null && !l.yt) errors.push(`${at}: t needs the lesson yt`);
      if (x.e != null && !(Number.isInteger(x.e) && x.e > x.t)) errors.push(`${at}: e = end second, after t`);
      if (x.alt && (!Array.isArray(x.alt) || x.alt.some((a) => typeof a !== 'string' || !a))) errors.push(`${at}: alt must be strings`);
    }
  }
  return errors;
}

async function syncAudio(data, english, cx) {
  const cxItems = cx.lessons.flatMap((l) => l.items);
  return await syncDir(AUDIO, [...data.words.map((w) => w.hanzi), ...data.sentences.map(sentenceText), ...cxItems.map((x) => x.zh)], VOICE)
    + await syncDir(path.join(AUDIO, 'en'), [...data.words.map((w) => w.en), ...data.sentences.map((s) => s.en),
      ...english.words.map((w) => w.word), ...english.sentences.map((s) => s.text), ...cxItems.map((x) => x.en)], VOICE_EN)
    // English Luyện nghe reads the Vietnamese meaning after the English: audio/vi/<english text>.mp3 (Vietnamese text has "/" and runs past 255 bytes).
    // ponytail: keyed by the English text, so an edited meaning keeps its old mp3 until that file is deleted.
    + await syncDir(path.join(AUDIO, 'vi'), [...english.words.map((w) => [w.word, w.meanings.join('; ')]),
      ...english.sentences.map((s) => [s.text, s.vi]),
      // Chinese practice reads the Vietnamese meaning too: audio/vi/<hanzi or sentence>.mp3.
      ...data.words.map((w) => [w.hanzi, w.meanings.join('; ')]), ...data.sentences.map((s) => [sentenceText(s), s.vi]),
    ], VOICE_VI)
    // /english/ Chinese translation: audio/zhen/<english text>.mp3.
    + await syncDir(path.join(AUDIO, 'zhen'), [...english.words.map((w) => [w.word, w.zh]), ...english.sentences.map((s) => [s.text, s.zh])], VOICE)
    // Chinext Education: own dir, its Vietnamese differs from the main app's for the same hanzi.
    + await syncDir(path.join(AUDIO, 'vicx'), cxItems.map((x) => [x.zh, x.vi]), VOICE_VI);
}

/** Make `dir` hold exactly one `<text>.mp3` per text; a `[name, text]` pair speaks `text` into `<name>.mp3`. */
async function syncDir(dir, texts, voice) {
  await mkdir(dir, { recursive: true });
  const say = new Map(texts.map((t) => (Array.isArray(t) ? t : [t, t])));
  const wanted = new Set(say.keys());
  const existing = new Set((await readdir(dir)).filter((f) => f.endsWith('.mp3')).map((f) => f.slice(0, -4)));
  for (const f of existing) if (!wanted.has(f)) await unlink(path.join(dir, f + '.mp3'));
  // .say.json {name: spoken text}: an edited text regenerates its mp3 (pairs only; plain names speak themselves).
  const manPath = path.join(dir, '.say.json');
  const man = JSON.parse(await readFile(manPath, 'utf8').catch(() => '{}'));
  const pairs = texts.some(Array.isArray);
  const missing = [...wanted].filter((t) => !existing.has(t) || (pairs && man[t] !== say.get(t)));
  const run = promisify(execFile);
  const bin = process.env.EDGE_TTS ?? 'edge-tts';
  // ponytail: 4 parallel edge-tts processes; fine for a few dozen files per lesson.
  for (let i = 0; i < missing.length; i += 4) {
    await Promise.all(missing.slice(i, i + 4).map(async (text) => {
      // edge-tts drops requests now and then (NoAudioReceived): retry, and never leave an empty mp3 behind.
      // The Vietnamese voice rejects some text+rate pairs outright, so each retry also nudges the rate.
      for (let k = 0; ; k++) {
        try { return await run(bin, ['--voice', voice, `--rate=-${10 + (k % 4) * 3}%`, '--text', say.get(text), '--write-media', path.join(dir, text + '.mp3')]); }
        catch (e) { await unlink(path.join(dir, text + '.mp3')).catch(() => {}); if (k >= 15) throw e; await new Promise((r) => setTimeout(r, 1000 * (k + 1))); }
      }
    }));
  }
  if (pairs) await writeFile(manPath, JSON.stringify(Object.fromEntries([...say].sort(([a], [b]) => (a < b ? -1 : 1))), null, 0).replace(/","/g, '",\n"'));
  return missing.length;
}

async function main() {
  const data = JSON.parse(await readFile(DATA, 'utf8'));
  await writeFile(DATA, format(data));
  const english = JSON.parse(await readFile(ENGLISH, 'utf8'));
  await writeFile(ENGLISH, format(english));
  const cx = JSON.parse(await readFile(CHINEXT, 'utf8'));
  const errors = [...validate(data, await loadCedict()), ...validateEnglish(english), ...validateChinext(cx)];
  if (errors.length) {
    console.error(`FAIL: ${errors.length} problem(s) in data/vocab.json, data/english.json\n- ` + errors.join('\n- '));
    process.exit(1);
  }
  console.log(`OK: ${data.words.length} words, ${data.sentences.length} sentences; English ${english.words.length} words, ${english.sentences.length} sentences`);
  if (!process.argv.includes('--no-audio')) console.log(`Audio: ${await syncAudio(data, english, cx)} file(s) generated`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
