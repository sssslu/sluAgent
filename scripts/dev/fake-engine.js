// 가짜 llama-server. 엔진 프로세스 관리(src/main/engine/server.js)를 진짜 엔진 · 모델 · GPU 없이 시험할 때 쓴다.
//   node fake-engine.js -m model.gguf --host 127.0.0.1 --port <포트> -c <컨텍스트> …   (scripts/dev/test-server.js 가 띄운다)
// 동작은 환경 변수로 정한다:
//   FAKE_LOAD_MS     준비될 때까지(/health 가 200 을 줄 때까지) 걸리는 시간. 기본 300
//   FAKE_OOM_ABOVE   이 값보다 큰 컨텍스트로 띄우면 진짜 엔진처럼 "out of memory" 를 찍고 끝난다
//   FAKE_CTX         /props 가 알려 줄 컨텍스트(없으면 받은 값 그대로)
//   FAKE_STARTS      띄울 때마다 한 줄씩 적을 파일(몇 번, 어떤 컨텍스트로 띄웠는지 시험이 본다)
const fs = require('fs');
const http = require('http');

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : '';
};
const port = Number(arg('--port'));
const ctx = Number(arg('-c'));
const loadMs = Number(process.env.FAKE_LOAD_MS || 300);
const oomAbove = Number(process.env.FAKE_OOM_ABOVE || 0);

if (process.env.FAKE_STARTS) fs.appendFileSync(process.env.FAKE_STARTS, `${process.pid} ${arg('-m')} ${ctx}\n`);
console.error(`fake engine: model ${arg('-m')}, ctx ${ctx}, port ${port}`);

if (oomAbove && ctx > oomAbove) {
  setTimeout(() => {
    console.error('ggml_backend_cuda_buffer_type_alloc_buffer: allocating 9000.00 MiB on device 0: cudaMalloc failed: out of memory');
    process.exit(1);
  }, 120);
} else {
  const t0 = Date.now();
  const json = (res, status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  http
    .createServer((req, res) => {
      const ready = Date.now() - t0 >= loadMs;
      if (req.url === '/health') return json(res, ready ? 200 : 503, { status: ready ? 'ok' : 'loading model' });
      if (req.url === '/props') return json(res, 200, { default_generation_settings: { n_ctx: Number(process.env.FAKE_CTX || ctx) }, chat_template_caps: { supports_tools: true } });
      if (req.url === '/models/sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        return res.end('data: {"data":{"memory":{"devices":[{"name":"CUDA0","kind":"gpu","model":1000,"context":10,"compute":1}]}}}\n\n');
      }
      json(res, 404, {});
    })
    .listen(port, '127.0.0.1');
}
