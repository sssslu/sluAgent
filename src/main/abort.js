// 중지(취소)로 끝났음을 알리는 오류. 부르는 쪽은 name 이 'AbortError' 인지로 가린다.
const abortError = (text = '중지됨') => Object.assign(new Error(text), { name: 'AbortError' });

// 받기를 멈추는 데는 두 가지가 있다.
//   사용자가 [취소]를 눌렀다(cancel): 받던 것을 바로 지운다
//   앱을 끄느라 멈췄다(그냥 abort): 남겨 두고 다음에 이어받는다
const cancel = (ctrl) => ctrl.abort(Object.assign(abortError('취소됨'), { discard: true }));
const cancelled = (signal) => !!(signal && signal.aborted && signal.reason && signal.reason.discard);

// 쉬기. 도중에 멈추라고 하면(이미 멈추라고 했으면 바로) AbortError 로 끝난다
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError('취소됨'));
    const stop = () => {
      clearTimeout(t);
      reject(abortError('취소됨'));
    };
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', stop, { once: true });
  });

module.exports = { abortError, cancel, cancelled, sleep };
