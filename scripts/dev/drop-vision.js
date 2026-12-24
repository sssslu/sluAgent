// 시험용: 설치된 Qwen Image 2.1 의 기록에서 그림을 읽는 파일(llm_vision)을 빼서 0.8.0 때 설치한 것처럼 만든다.
//   node scripts/dev/drop-vision.js <시험 데이터 폴더(SLUAGENT_HOME)>     sluAgent-dev 아래의 폴더만 받는다
const fs = require('fs');
const path = require('path');

const home = path.resolve(process.argv[2] || '');
if (!home.toLowerCase().includes('sluagent-dev')) throw new Error('시험 폴더(sluAgent-dev 아래)만 고칩니다: ' + home);
process.env.SLUAGENT_HOME = home;
const store = require('../../src/main/media/store');

(async () => {
  for (const m of (await store.list('image')).filter((x) => x.family === 'qwen-image-21')) {
    const { llm_vision: gone, ...slots } = m.slots;
    await store.add({ ...m, slots, files: m.files.filter((f) => f.rel !== gone) });
    console.log('뺐음:', m.id, gone);
  }
})();
