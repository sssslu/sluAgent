// 화면 확인(소리): 소리 홈(하는 일로 거르기 · 순위 없음) → 설치 → 소리 화면에서 하는 일마다 한 번씩
//   (글 → 음성 · 목소리 복제 · 목소리 설계 · 목소리 바꾸기 · 받아쓰기 · 음악 · 효과음 · 소리 나누기), 파일 넣기 · 마이크 녹음, 중지, 결과 보기 · 휴지통.
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-media-audio.js
// 준비: node scripts/dev/media-mock.js --slow 30
//       앱은 SLUAGENT_HF_BASE=http://127.0.0.1:11995, SLUAGENT_MEDIA_EXE_AUDIO=<node.exe>, SLUAGENT_MEDIA_PREARGS_AUDIO='["…/scripts/dev/fake-audio.js"]',
//       FAKE_AUDIO_MS=1500 과 가짜 마이크(--use-fake-device-for-media-stream --use-fake-ui-for-media-stream)로 띄운다.
// 진짜 엔진 · 모델 · GPU · 마이크를 쓰지 않는다. 소리 모델이 설치되지 않은 시험 프로필에서 돌린다.
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = {};
  const fails = [];
  const check = (name, ok, detail) => {
    out[name] = ok ? true : { fail: detail === undefined ? true : detail };
    if (!ok) fails.push(name);
  };
  const until = async (fn, ms = 15000, step = 100) => {
    const t0 = Date.now();
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() - t0 > ms) return null;
      await w(step);
    }
  };
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const text = (el) => (el ? el.innerText.replace(/\s*\n+\s*/g, ' | ') : '');
  const row = (id) => {
    const r = $(`.media-rec[data-item="${id}"]`);
    if (r && !$('.rt-detail', r)) $('.rt-more', r).click(); // 받을 파일 · 라이선스는 줄을 펼쳐야 나온다
    return r;
  };
  const card = (id) => $(`.model-card[data-model="${id}"]`);
  const setVal = (el, v) => {
    el.focus();
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const f = (k) => $(`.studio-form [data-f="${k}"]`);
  const go = () => $('[data-act=go]');
  const labels = () => $$('.studio-form .fld-label').map((e) => e.textContent);
  const hint = () => text($('.form-foot .fld-hint'));
  const modalBtn = (label) => $$('#modal-root .modal .btn').find((b) => b.textContent.includes(label));
  const last = async (n = 1) => (await window.api.media.outputs('audio', { limit: n })).items;
  // 사인파 WAV 파일(48kHz 스테레오 — 모델이 받는 모양과 일부러 다르게)
  const makeWav = (name, seconds, rate = 48000, channels = 2, hz = 330) => {
    const frames = Math.round(seconds * rate);
    const buf = new ArrayBuffer(44 + frames * channels * 2);
    const v = new DataView(buf);
    const str = (o, s) => {
      for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
    };
    str(0, 'RIFF');
    v.setUint32(4, 36 + frames * channels * 2, true);
    str(8, 'WAVEfmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, channels, true);
    v.setUint32(24, rate, true);
    v.setUint32(28, rate * channels * 2, true);
    v.setUint16(32, channels * 2, true);
    v.setUint16(34, 16, true);
    str(36, 'data');
    v.setUint32(40, frames * channels * 2, true);
    for (let i = 0; i < frames; i++) {
      const s = Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 8000);
      for (let c = 0; c < channels; c++) v.setInt16(44 + (i * channels + c) * 2, s, true);
    }
    return new File([buf], name, { type: 'audio/wav' });
  };
  // 파일 고르기 칸에 파일을 넣는다(사람이 고른 것과 같은 길)
  const putFile = async (key, file) => {
    const inp = $(`[data-in="${key}"] input[type=file]`);
    const dt = new DataTransfer();
    dt.items.add(file);
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    return until(() => $(`[data-in="${key}"] .aud-have audio`), 8000);
  };
  const pick = async (id) => {
    setVal($('.model-select'), id);
    await until(() => $('.model-select').value === id && go(), 3000);
    await w(150);
  };
  // [시작]을 누르고 끝날 때까지 기다린다
  const run = async (ms = 40000) => {
    go().click();
    const started = await until(() => $('.now-run'), 6000);
    const done = await until(() => !$('.now-run') && ($('.now-done-audio') || $('.stage-now .banner')), ms);
    return !!started && !!done && !!$('.now-done-audio');
  };
  const playable = async (a) => {
    if (!a) return 0;
    a.preload = 'metadata';
    a.load();
    await until(() => a.readyState >= 1 || a.error, 6000);
    return a.error ? -1 : a.duration;
  };

  // ---------- 소리 홈 ----------
  if ($('.studio')) {
    $('[data-act=back]').click();
    await w(300);
  }
  $('.kind-tabs [data-kind=audio]').click();
  await until(() => $$('.media-rec').length >= 14);
  const groupOf = (task) => {
    const out = [];
    for (let e = $(`.rt-group[data-group=${task}]`)?.nextElementSibling; e && e.classList.contains('rec'); e = e.nextElementSibling) out.push(e.dataset.item);
    return out;
  };
  check('소리 홈: 모델 14개, 이미지 · 영상 모델은 없다', new Set($$('.media-rec').map((r) => r.dataset.item)).size === 14 && !row('sd15') && !!row('kokoro'), $$('.media-rec').length);
  check('소리 홈: 제목과 고른 종류', /내 소리 모델/.test(text($('.sec-head'))) && $('.kind-tabs .seg-btn.on').dataset.kind === 'audio');
  check('순위 번호가 없고, 순위가 없다고 적는다', $$('.rec-rank').length === 0 && /순위는 없습니다/.test(text($('.media-home'))), $$('.rec-rank').length);
  check('하는 일을 적는다', /글 → 음성/.test(text(row('kokoro'))) && /목소리 복제/.test(text(row('chatterbox'))) && /목소리 바꾸기/.test(text(row('chatterbox'))) && /받아쓰기/.test(text(row('qwen3-asr-0.6b'))) && /소리 나누기/.test(text(row('htdemucs'))), text(row('chatterbox')));
  check('라이선스를 사람 말로 적는다', /GPL 3\.0/.test(text(row('seed-vc'))) && !/stabilityai-ai-community/.test(text(row('stable-audio-3-medium'))) && /Apache 2\.0/.test(text(row('kokoro'))), text(row('stable-audio-3-medium')));
  check('돌려 보지 못했다고 알린다', !!$('[data-note=audio-trial]') && /실제로 돌려 확인하지는 못했습니다/.test(text(row('kokoro'))));
  check('한국어가 되는지 한눈에 보인다', text($('.rt-ko', row('kokoro'))) === '안 됨' && text($('.rt-ko', row('qwen3-tts-custom-0.6b'))) === '됨' && text($('.rt-ko', row('htdemucs'))) === '');
  await until(() => $$('.status-chips .chip').length >= 2, 15000); // 이 PC 의 사양을 알아내야 권할 수 있다(켠 뒤 1~2초)
  check('권하는 양자화가 먼저 골라져 있다(Kokoro Q8_0 190MB)', $('.quant-select', row('kokoro')).value === 'Q8_0' && /190\s*MB/.test(text($('.media-size', row('kokoro')))), [$('.quant-select', row('kokoro')).value, text($('.media-size', row('kokoro')))]);
  check('하는 일별로 묶는다: 여덟 묶음', $$('.rt-group').map((g) => g.dataset.group).join() === 'tts,clone,design,vc,asr,music,sfx,sep', $$('.rt-group').map((g) => text(g)));
  check('묶음: 받아쓰기 2개', groupOf('asr').join() === 'qwen3-asr-0.6b,qwen3-asr-1.7b', groupOf('asr'));
  check('두 가지 일을 하는 모델은 양쪽 묶음에 나온다(Chatterbox)', groupOf('clone').includes('chatterbox') && groupOf('vc').sort().join() === 'chatterbox,seed-vc', [groupOf('clone'), groupOf('vc')]);

  // ---------- 설치 ----------
  const want = ['kokoro', 'qwen3-tts-custom-0.6b', 'qwen3-tts-base-0.6b', 'qwen3-tts-design-1.7b', 'chatterbox', 'qwen3-asr-0.6b', 'ace-step-turbo', 'stable-audio-3-small-sfx', 'htdemucs'];
  const ids = {};
  for (const id of want) {
    const q = $('.quant-select', row(id)).value;
    ids[id] = `audio/${id}/${q}`;
    $('[data-act=install]', row(id)).click();
    await until(() => card(ids[id]), 40000);
  }
  check('설치: 9개가 "내 소리 모델"에 생긴다', want.every((id) => card(ids[id])), want.filter((id) => !card(ids[id])));
  check('설치한 모델 카드: 하는 일과 [사용하기]', /목소리 복제 · 목소리 바꾸기/.test(text(card(ids.chatterbox))) && /사용하기/.test(text(card(ids.chatterbox))), text(card(ids.chatterbox)));
  const mk = (await window.api.media.models('audio')).find((m) => m.id === ids.kokoro);
  check('설치 기록: 파일 하나, 하는 일과 엔진 계열', mk && mk.files.length === 1 && mk.audioFamily === 'kokoro_tts' && mk.modes[0].mode === 'tts' && mk.modes[0].route === 'tts', mk && [mk.files.length, mk.audioFamily, mk.modes]);
  check('목록에서 [들어가기]로 바뀐다', /들어가기/.test(text($('.rec-actions', row('kokoro')))) && !$('[data-act=install]', row('kokoro')), text($('.rec-actions', row('kokoro'))));

  // ---------- 글 → 음성 (Kokoro: 목소리 54개, 빠르기) ----------
  $('[data-act=open]', card(ids.kokoro)).click();
  await until(() => $('.studio-audio') && go());
  check('소리 화면: 제목 · 고른 모델', /소리/.test(text($('.studio-title'))) && text($('.form-lead h2')) === '글 읽어 주기' && $('.model-select').value === ids.kokoro && $$('.model-select option').length === 9, $$('.model-select option').length);
  check('글 → 음성: 입력 칸(글 · 목소리 · 빠르기)', labels().join(',') === '읽을 글,목소리,빠르기,시드' || labels().join(',') === '읽을 글,목소리,빠르기', labels());
  check('글이 없으면 시작할 수 없고 이유를 적는다', go().disabled === true && /읽을 글/.test(hint()) && /읽어 주기/.test(go().textContent), [go().disabled, hint()]);
  const langs = $$('.voices [data-lang]').map((b) => b.dataset.lang);
  let voices = 0;
  for (const l of langs) {
    $(`.voices [data-lang="${l}"]`).click();
    voices += $$('.voice').length;
  }
  check('목소리 54개를 말마다 나눠 보여 주고, 기본은 Heart', voices === 54 && langs.length > 5 && f('voice').dataset.value === 'af_heart', [voices, langs.length, f('voice').dataset.value]);
  setVal(f('text'), 'Hello from the sound screen.');
  $('.voices [data-lang="영국 영어"]').click();
  $('[data-voice=bm_george]').click();
  check('목소리를 누르면 골라진다', $('[data-voice=bm_george]').classList.contains('on') && $$('.voice.on').length === 1);
  setVal(f('speed'), '1.25');
  check('글을 적으면 시작할 수 있다', go().disabled === false && hint() === '');
  go().click();
  await until(() => $('.now-run'), 6000);
  check('엔진을 띄우는 동안: 무엇을 하는지 적는다', /준비 중|엔진을 켜는 중|읽는 중/.test(text($('.now-stage'))), text($('.now-stage')));
  await until(() => /읽는 중/.test(text($('.now-stage'))), 8000);
  check('하는 중: 무엇을 하는지 · 흐른 시간 · 중지 · 진행률은 모른다고 적는다', /읽는 중/.test(text($('.now-stage'))) && !!$('.bar.indet') && !!$('.now-time') && !!$('[data-act=stop]') && /알려 주지 않습니다/.test(text($('.now-note'))) && /대기열에 넣기/.test(go().textContent), text($('.now-run')));
  await until(() => $('.now-done-audio audio'), 30000);
  check('끝: 재생기가 나온다', !!$('.now-done-audio .aud-card audio') && /^sluagent-media:\/\/out\/audio\//.test($('.now-done-audio audio').src), $('.now-done-audio audio') && $('.now-done-audio audio').src);
  const d1 = await playable($('.now-done-audio audio'));
  check('만든 소리를 재생기가 읽는다(길이를 안다)', d1 > 0.3 && d1 < 60, d1);
  let r = (await last())[0];
  check('기록: 글 → 음성, 목소리 · 빠르기 · 시드 · 표본율', r && r.task === 'tts' && r.voice === 'bm_george' && /George/.test(r.voiceLabel || '') && r.speed === 1.25 && Number.isInteger(r.seed) && r.sampleRate === 24000 && r.channels === 1 && r.ext === 'wav' && r.prompt === 'Hello from the sound screen.', r);
  await until(() => $$('.aud-row').length === 1, 5000);
  check('만든 것 목록: 한 줄(글 · 모델 · 목소리 · 길이)과 재생기', $$('.aud-row').length === 1 && /Hello from the sound screen/.test(text($('.aud-row'))) && /Kokoro 82M/.test(text($('.aud-row'))) && /George/.test(text($('.aud-row'))) && !!$('.aud-row audio'), text($('.aud-row')));

  // ---------- 글 → 음성 (Qwen3-TTS 정해진 목소리: 언어 · 말투) ----------
  await pick(ids['qwen3-tts-custom-0.6b']);
  check('다른 모델로 바꾸면 그 모델의 칸: 목소리 9개 · 말투 · 언어(자동), 빠르기 없음', $$('.voice').length === 9 && f('voice').dataset.value === 'sohee' && !!f('instruct') && !f('speed') && f('language').value === '' && /자동/.test(f('language').options[0].textContent) && f('language').options[1].value === 'ko', labels());
  check('같은 일을 하던 모델의 글을 가져온다', f('text').value === 'Hello from the sound screen.', f('text').value);
  setVal(f('text'), '안녕하세요. 소리 화면 시험입니다.');
  setVal(f('instruct'), '밝고 빠르게');
  setVal(f('language'), 'ko');
  check('말투 주문과 언어를 넣어 만든다', await run());
  r = (await last())[0];
  check('기록: 말투 · 언어 · 목소리', r && r.task === 'tts' && r.instruct === '밝고 빠르게' && r.language === 'ko' && r.voice === 'sohee' && !r.speed, r);

  // ---------- 목소리 복제 (Qwen3-TTS: 녹음 + 녹음 내용) ----------
  await pick(ids['qwen3-tts-base-0.6b']);
  check('목소리 복제: 입력 칸(글 · 녹음 · 녹음 내용 · 언어)', labels().slice(0, 4).join(',') === '읽을 글,흉내 낼 목소리,녹음에서 말한 내용,언어' && !!$('[data-in=voiceRef] [data-act=pick-voiceRef]') && !!$('[data-in=voiceRef] [data-act=rec-voiceRef]'), labels());
  setVal(f('text'), '이 목소리로 읽어 주세요.');
  check('녹음이 없으면 시작할 수 없다', go().disabled === true && /목소리 녹음/.test(hint()), hint());
  await putFile('voiceRef', makeWav('내 목소리.wav', 40));
  check('긴 녹음은 앞부분만 쓴다고 알려 준다(40초 → 30초)', /앞 30초만/.test(text($('[data-in=voiceRef]'))) && /내 목소리\.wav/.test(text($('[data-in=voiceRef]'))), text($('[data-in=voiceRef]')));
  check('넣은 녹음을 미리 들어 볼 수 있다', Math.abs((await playable($('[data-in=voiceRef] audio'))) - 30) < 0.2);
  check('녹음 내용을 적지 않으면 시작할 수 없다', go().disabled === true && /말한 내용/.test(hint()), hint());
  setVal(f('refText'), '안녕하세요, 제 목소리입니다.');
  check('다 채우면 시작할 수 있다', go().disabled === false);
  check('목소리 복제로 만든다', await run());
  r = (await last())[0];
  check('기록: 목소리 복제, 녹음 이름과 내용(소리 자료는 기록에 없다)', r && r.task === 'clone' && r.refName === '내 목소리.wav' && r.refText === '안녕하세요, 제 목소리입니다.' && !JSON.stringify(r).includes('base64'), r);
  // 빼기
  $('[data-act=clear-voiceRef]').click();
  await w(100);
  check('녹음 빼기: 다시 시작할 수 없게 된다', !$('[data-in=voiceRef] .aud-have') && go().disabled === true);

  // ---------- 마이크 녹음 ----------
  $('[data-act=rec-voiceRef]').click();
  const recOn = await until(() => $('[data-in=voiceRef] .aud-rec'), 8000);
  check('마이크 녹음: 녹음 중 표시와 시간', !!recOn && /녹음 중/.test(text(recOn)) && !!$('[data-act=rec-stop]'), text($('[data-in=voiceRef]')));
  await w(1700);
  if ($('[data-act=rec-stop]')) $('[data-act=rec-stop]').click();
  const recDone = await until(() => $('[data-in=voiceRef] .aud-have audio'), 10000);
  const recLen = recDone ? await playable(recDone) : 0;
  check('마이크 녹음: 끝내면 들어 볼 수 있는 소리가 된다(1~3초)', !!recDone && /녹음 /.test(text($('[data-in=voiceRef] .aud-name'))) && recLen > 1 && recLen < 3.5, [text($('[data-in=voiceRef]')), recLen]);
  check('녹음한 목소리로 만든다', go().disabled === false && (await run()));
  r = (await last())[0];
  check('기록: 녹음한 소리의 이름', r && r.task === 'clone' && /^녹음 /.test(r.refName || ''), r && r.refName);

  // ---------- 목소리 설계 ----------
  await pick(ids['qwen3-tts-design-1.7b']);
  check('목소리 설계: 입력 칸(글 · 어떤 목소리 · 언어), 녹음 칸 없음', labels().slice(0, 3).join(',') === '읽을 글,어떤 목소리,언어' && !$('.aud-box'), labels());
  setVal(f('text'), '오늘의 날씨를 알려 드립니다.');
  check('목소리 설명이 없으면 시작할 수 없다', go().disabled === true && /어떤 목소리/.test(hint()), hint());
  setVal(f('instruct'), '차분하고 낮은 중년 남성 해설자');
  check('목소리 설계로 만든다', await run());
  r = (await last())[0];
  check('기록: 목소리 설계와 설명', r && r.task === 'design' && r.instruct === '차분하고 낮은 중년 남성 해설자', r);

  // ---------- 한 모델이 두 가지 일(Chatterbox: 복제 · 바꾸기) ----------
  await pick(ids.chatterbox);
  check('하는 일이 둘이면 고르는 단추가 나온다', $$('.mode-tabs .seg-btn').map((b) => b.textContent).join(',') === '목소리 복제,목소리 바꾸기' && $('.mode-tabs .seg-btn.on').dataset.mode === 'clone', $$('.mode-tabs .seg-btn').map((b) => b.textContent));
  check('Chatterbox 복제: 녹음 내용 칸이 없고, 언어는 꼭 골라야 해서 "자동"이 없다', !f('refText') && f('language').value === 'ko' && ![...f('language').options].some((o) => o.value === ''), [labels(), f('language').value]);
  $('.mode-tabs [data-mode=vc]').click();
  await until(() => $('[data-in=audio]'), 3000);
  check('목소리 바꾸기: 입력 칸(바꿀 소리 · 닮게 할 목소리), 글 · 언어 칸 없음', labels().slice(0, 2).join(',') === '바꿀 소리,닮게 할 목소리' && !f('text') && !f('language') && /목소리 바꾸기/.test(go().textContent), labels());
  check('소리가 없으면 시작할 수 없다', go().disabled === true && /바꿀 소리/.test(hint()), hint());
  await putFile('audio', makeWav('말하는 소리.wav', 4));
  check('하나만 넣으면 아직 시작할 수 없다', go().disabled === true && /닮게 할 목소리/.test(hint()), hint());
  await putFile('voiceRef', makeWav('닮을 목소리.wav', 6, 44100, 1));
  check('둘 다 넣으면 시작할 수 있다', go().disabled === false);
  check('목소리를 바꾼다', await run());
  r = (await last())[0];
  check('기록: 목소리 바꾸기, 넣은 소리 이름 둘, 길이는 넣은 소리와 같다(4초)', r && r.task === 'vc' && r.audioName === '말하는 소리.wav' && r.refName === '닮을 목소리.wav' && Math.abs(r.seconds - 4) < 0.1, r);
  await until(() => /말하는 소리/.test(text($$('.aud-row')[0])), 5000);
  check('목록의 줄 이름은 넣은 소리 이름', /말하는 소리\.wav/.test(text($$('.aud-row')[0])) && /목소리 바꾸기/.test(text($$('.aud-row')[0])), text($$('.aud-row')[0]));

  // ---------- 받아쓰기 ----------
  await pick(ids['qwen3-asr-0.6b']);
  check('받아쓰기: 입력 칸(소리 · 언어), 시드 없음', labels().join(',') === '받아 적을 소리,언어' && !f('seed') && /받아 적기/.test(go().textContent) && f('language').value === '', labels());
  check('모델을 바꾸면 앞에서 넣은 소리는 따라오지 않는다', !$('[data-in=audio] .aud-have') && go().disabled === true);
  await putFile('audio', makeWav('회의 녹음.wav', 5));
  check('받아 적는다', await run());
  const asrText = text($('.now-done-audio .aud-text'));
  check('결과가 글로 나온다 — 엔진에는 16kHz 모노로 바뀌어 들어갔다(넣은 것은 48kHz 스테레오)', /가짜 받아쓰기 5\.0초 16000Hz 1ch/.test(asrText) && !$('.now-done-audio audio'), asrText);
  r = (await last())[0];
  check('기록: 글 파일, 넣은 소리 이름', r && r.task === 'asr' && r.ext === 'txt' && /가짜 받아쓰기/.test(r.text || '') && r.audioName === '회의 녹음.wav', r);
  await until(() => /가짜 받아쓰기/.test(text($$('.aud-row')[0])), 5000);
  check('목록에서는 받아 적은 글과 [복사]', /가짜 받아쓰기/.test(text($$('.aud-row')[0])) && /복사/.test(text($$('.aud-row')[0])) && !$('audio', $$('.aud-row')[0]), text($$('.aud-row')[0]));

  // ---------- 음악 (가사 · 길이) + 중지 ----------
  await pick(ids['ace-step-turbo']);
  check('음악: 입력 칸(어떤 음악 · 가사 · 길이)', labels().slice(0, 3).join(',') === '어떤 음악,가사 (선택),길이' && f('seconds').min === '10' && f('seconds').max === '240' && f('seconds').value === '60' && /음악 만들기/.test(go().textContent), [labels(), f('seconds').value]);
  $('[data-idea="smooth jazz"]').click();
  $('[data-idea=piano]').click();
  const both = f('text').value === 'smooth jazz, piano' && $$('[data-idea].on').length === 2;
  $('[data-idea=piano]').click();
  check('음악: 분위기 단추를 누르면 영어로 덧붙이고, 다시 누르면 뺀다', both && f('text').value === 'smooth jazz', f('text').value);
  $('[data-part="[chorus]"]').click();
  $('[data-len="30"]').click();
  check('음악: 가사 구간과 길이 단추', f('lyrics').value === '[chorus]\n' && f('seconds').value === '30' && $('[data-len="30"]').classList.contains('on'), [f('lyrics').value, f('seconds').value]);
  setVal(f('text'), 'warm lo-fi hip hop, soft electric piano');
  setVal(f('lyrics'), '[verse]\n오늘도 좋은 하루');
  setVal(f('seconds'), '12');
  go().click();
  await until(() => $('.now-run [data-act=stop]'), 6000);
  $('.now-run [data-act=stop]').click();
  const stopped = await until(() => /중지했습니다/.test(text($('.stage-now'))), 15000);
  await until(() => /음악 만들기/.test(go().textContent) && !go().disabled, 5000);
  check('중지: 바로 멈추고 알려 준다', !!stopped && /음악 만들기/.test(go().textContent) && go().disabled === false, text($('.stage-now')));
  const before = (await window.api.media.outputs('audio', { limit: 1 })).total;
  await w(700); // 단추는 두 번 누르기를 막느라 0.6초 안의 누름을 듣지 않는다
  check('중지한 뒤 다시 하면 된다(엔진을 다시 띄운다)', await run());
  r = (await last())[0];
  check('기록: 음악, 가사 · 길이 12초 · 스테레오 44.1kHz', r && r.task === 'music' && /오늘도 좋은 하루/.test(r.lyrics || '') && Math.abs(r.seconds - 12) < 0.1 && r.channels === 2 && r.sampleRate === 44100 && (await window.api.media.outputs('audio', { limit: 1 })).total === before + 1, r);

  // ---------- 효과음 ----------
  await pick(ids['stable-audio-3-small-sfx']);
  check('효과음: 입력 칸(어떤 소리 · 길이), 가사 없음', labels().slice(0, 2).join(',') === '어떤 소리,길이' && !f('lyrics') && f('seconds').value === '8' && f('seconds').max === '30', labels());
  setVal(f('text'), 'footsteps on gravel, close up');
  setVal(f('seconds'), '3');
  check('효과음을 만든다', await run());
  r = (await last())[0];
  check('기록: 효과음 3초', r && r.task === 'sfx' && Math.abs(r.seconds - 3) < 0.1, r);

  // ---------- 소리 나누기 ----------
  await pick(ids.htdemucs);
  check('소리 나누기: 파일만 넣는다(마이크 없음)', labels().join(',') === '나눌 소리' && !!$('[data-act=pick-audio]') && !$('[data-act=rec-audio]'), labels());
  await putFile('audio', makeWav('노래.wav', 6, 44100, 2));
  const n0 = $$('.aud-row').length;
  check('소리를 나눈다', await run());
  const cards = $$('.now-done-audio .aud-card');
  check('결과: 갈래 넷(드럼 · 베이스 · 나머지 · 보컬)마다 재생기', cards.length === 4 && ['드럼', '베이스', '나머지', '보컬'].every((s) => cards.some((c) => text(c).includes(s))) && cards.every((c) => $('audio', c)), cards.map((c) => text(c)));
  const stems = await last(4);
  check('기록: 갈래마다 하나씩, 넣은 노래 이름', stems.length === 4 && stems.every((s) => s.task === 'sep' && s.audioName === '노래.wav' && s.label && s.stem), stems.map((s) => [s.task, s.label, s.stem]));
  await until(() => $$('.aud-row').length === n0 + 4, 5000);
  check('목록에 네 줄이 더해진다', $$('.aud-row').length === n0 + 4, [n0, $$('.aud-row').length]);

  // ---------- 결과 보기 · 다시 쓰기 · 삭제 ----------
  const total = $$('.aud-row').length;
  const ttsRow = $$('.aud-row').find((x) => /Hello from the sound screen/.test(text(x)));
  $('[data-act=detail]', ttsRow).click();
  await until(() => $('#modal-root .viewer.audio'), 3000);
  const vt = text($('#modal-root .viewer'));
  check('자세히: 하는 일 · 모델 · 목소리 · 빠르기 · 형식 · 시드와 재생기', /글 → 음성/.test(vt) && /Kokoro 82M · Q8_0/.test(vt) && /George/.test(vt) && /1\.25×/.test(vt) && /24000Hz · 모노 · WAV/.test(vt) && /시드/.test(vt) && !!$('#modal-root .viewer audio'), vt);
  $('#modal-root [data-act=reuse]').click();
  await until(() => !$('#modal-root .viewer') && $('.model-select').value === ids.kokoro, 3000);
  check('이 설정으로 다시: 모델 · 글 · 목소리 · 빠르기 · 시드가 채워진다', $('.model-select').value === ids.kokoro && f('text').value === 'Hello from the sound screen.' && f('voice').dataset.value === 'bm_george' && f('speed').value === '1.25' && f('seed').value !== '', [$('.model-select').value, f('text').value, f('voice').value, f('speed').value, f('seed') && f('seed').value]);
  $('[data-act=detail]', $$('.aud-row')[0]).click();
  await until(() => $('#modal-root .viewer.audio'), 3000);
  check('소리 나누기 결과에는 [이 설정으로 다시]가 없다', !$('#modal-root [data-act=reuse]'));
  // 듣고 있던 다른 줄은 목록이 바뀌어도 그대로 있어야 한다
  const kept = $$('.aud-row')[3];
  $('#modal-root [data-act=trash]').click();
  await until(() => $$('.aud-row').length === total - 1, 5000);
  check('휴지통으로: 목록에서 사라지고, 다른 줄은 다시 만들지 않는다', $$('.aud-row').length === total - 1 && kept.isConnected, [total, $$('.aud-row').length]);
  $$('#modal-root .btn')
    .find((b) => b.textContent === '닫기')
    .click();
  await until(() => !$('#modal-root .viewer'), 3000);
  $('.aud-row .gal-star').click();
  await until(() => $('.aud-row.fav'), 3000);
  $('.aud-row .gal-check').click();
  await until(() => !$('.gal-bar').hidden, 2000);
  check('소리도 즐겨찾기 · 고르기가 된다', !!$('.aud-row.fav') && /1개 고름/.test(text($('.gal-bar'))), text($('.gal-bar')));
  $('.gal-bar [data-act=unpick]').click();

  // ---------- 나갔다 와도 입력이 남는다 ----------
  await pick(ids['qwen3-tts-design-1.7b']);
  check('모델마다 입력을 기억한다', f('instruct').value === '차분하고 낮은 중년 남성 해설자' && f('text').value === '오늘의 날씨를 알려 드립니다.', [f('instruct').value, f('text').value]);
  $('[data-act=back]').click();
  await until(() => $('.media-home'));
  check('뒤로: 소리 홈으로 돌아온다', $('.kind-tabs .seg-btn.on').dataset.kind === 'audio' && $$('.model-card').length === 9, $$('.model-card').length);
  $('[data-act=open]', card(ids.htdemucs)).click();
  await until(() => $('.studio-audio') && go());
  check('카드에서 열면 그 모델로 열린다', $('.model-select').value === ids.htdemucs && labels().join(',') === '나눌 소리', $('.model-select').value);
  $('[data-act=back]').click();
  await until(() => $('.media-home'));

  // 다른 종류는 그대로다
  $('.kind-tabs [data-kind=image]').click();
  await until(() => $$('.media-rec').length && !row('kokoro'), 5000);
  check('이미지 목록에는 소리 모델이 없다', !row('kokoro') && $$('.rec-rank').length > 0);
  $('.kind-tabs [data-kind=audio]').click();
  await until(() => row('kokoro'), 5000);

  out.fails = fails;
  out.summary = `${Object.keys(out).length - 1 - fails.length}/${Object.keys(out).length - 1} 통과`;
  return JSON.stringify(out, null, 1);
})();
