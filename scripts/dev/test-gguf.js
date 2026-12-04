// 확인: engine/gguf.js 가 이 PC의 Ollama 모델 파일을 제대로 읽는가.
// Ollama 가 따로 저장해 둔 메타데이터(~/.ollama/models/metadata/*.json)와 값을 비교한다. 모델을 올리지 않는다.
//   node scripts/dev/test-gguf.js
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const gguf = require('../../src/main/engine/gguf');
const caps = require('../../src/main/engine/caps');
const paths = require('../../src/main/engine/paths');

(async () => {
  const root = paths.ollamaModels();
  const blobs = path.join(root, 'blobs');
  const metaDir = path.join(root, 'metadata');
  const files = fs.existsSync(metaDir) ? fs.readdirSync(metaDir).filter((f) => f.endsWith('.json')) : [];
  if (!files.length) {
    console.log('비교할 Ollama 메타데이터가 없습니다:', metaDir);
    return;
  }
  let checked = 0;
  for (const f of files) {
    const blob = path.join(blobs, f.replace(/\.json$/, ''));
    if (!fs.existsSync(blob)) continue;
    const ref = JSON.parse(fs.readFileSync(path.join(metaDir, f), 'utf8')).kv || {};
    const t0 = process.hrtime.bigint();
    const d = await gguf.describe(blob);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const arch = ref['general.architecture'];
    assert.strictEqual(d.arch, arch, 'architecture');
    assert.strictEqual(d.contextLength, ref[`${arch}.context_length`], 'context_length');
    assert.strictEqual(d.blockCount, ref[`${arch}.block_count`], 'block_count');
    assert.strictEqual(d.chatTemplate, ref['tokenizer.chat_template'], 'chat_template');
    assert.strictEqual(d.title, ref['general.name'], 'name');
    assert.strictEqual(d.quantization, gguf.FTYPE[ref['general.file_type']], 'file_type');
    const c = caps.fromTemplate(d.chatTemplate);
    const kvMiBPer32k = (bytesPerElem) => Math.round((d.kvElemsPerToken * bytesPerElem * 32768) / 1048576);
    console.log(
      [
        d.title.padEnd(30),
        d.arch.padEnd(10),
        d.parameterSize.padStart(6),
        d.quantization.padEnd(7),
        `ctx ${d.contextLength}`.padEnd(11),
        `layers ${d.blockCount}`.padEnd(10),
        `KV@32K f16 ${kvMiBPer32k(2)}MiB / q8_0 ${kvMiBPer32k(34 / 32)}MiB`.padEnd(38),
        `caps ${c.capabilities.join(',')}${c.thinking ? (c.thinkingToggle ? ' (끌 수 있음)' : ' (항상 생각)') : ''}`.padEnd(42),
        `${(d.headerBytes / 1048576).toFixed(1)}MB header, ${ms.toFixed(0)}ms`,
      ].join(' | ')
    );
    checked++;
  }
  // 손상된 파일은 분명한 오류를 내야 한다
  const tmp = path.join(require('os').tmpdir(), 'gguf-truncated-test.gguf');
  const anyBlob = path.join(blobs, files[0].replace(/\.json$/, ''));
  const fd = fs.openSync(anyBlob, 'r');
  const head = Buffer.alloc(4096);
  fs.readSync(fd, head, 0, head.length, 0);
  fs.closeSync(fd);
  fs.writeFileSync(tmp, head);
  await assert.rejects(() => gguf.describe(tmp), /끊겼습니다/);
  fs.writeFileSync(tmp, 'not a gguf file at all');
  await assert.rejects(() => gguf.describe(tmp), /GGUF 파일이 아닙니다/);
  fs.unlinkSync(tmp);
  console.log(`OK: ${checked}개 파일이 Ollama 메타데이터와 일치, 손상 파일 2종 거부`);
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
