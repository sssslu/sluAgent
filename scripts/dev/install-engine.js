// 엔진 설치를 명령줄에서 실행한다(앱의 설치 화면과 같은 코드).
//   node scripts/dev/install-engine.js            실제 위치(%LOCALAPPDATA%\sluAgent)에 이 PC에 맞는 빌드 설치
//   SLUAGENT_HOME=<폴더> SLUAGENT_ENGINE_VARIANT=cpu node scripts/dev/install-engine.js   시험용
const runtime = require('../../src/main/engine/runtime');
const paths = require('../../src/main/engine/paths');

(async () => {
  console.log('위치:', paths.home());
  await runtime.cleanupStale();
  let st = await runtime.status();
  console.log('설치 전:', st.state, st.build, st.variant, `(${(st.downloadBytes / 1e6).toFixed(0)}MB)`);
  if (st.state !== 'ready') {
    let last = '';
    const t0 = Date.now();
    await runtime.install({
      onProgress: (p) => {
        const line = `${p.phase} ${p.file} ${p.percent.toFixed(0)}%`;
        const key = `${p.phase} ${p.file} ${Math.floor(p.percent / 10)}`;
        if (key !== last) {
          last = key;
          console.log('  ', line);
        }
      },
    });
    console.log(`설치에 ${((Date.now() - t0) / 1000).toFixed(0)}초`);
    st = await runtime.status();
  }
  console.log('설치 후:', st.state, st.version || '', st.exe || '', st.error || '');
  console.log('장치 인식:\n' + ((await runtime.listDevices()) || '(목록 없음)'));
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
