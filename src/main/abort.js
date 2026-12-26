// 중지(취소)로 끝났음을 알리는 오류. 부르는 쪽은 name 이 'AbortError' 인지로 가린다.
const abortError = (text = '중지됨') => Object.assign(new Error(text), { name: 'AbortError' });

// 받기를 멈추는 데는 두 가지가 있다.
//   사용자가 [취소]를 눌렀다(cancel): 받던 것을 바로 지운다
//   앱을 끄느라 멈췄다(그냥 abort): 남겨 두고 다음에 이어받는다
const cancel = (ctrl) => ctrl.abort(Object.assign(abortError('취소됨'), { discard: true }));
const cancelled = (signal) => !!(signal && signal.aborted && signal.reason && signal.reason.discard);

module.exports = { abortError, cancel, cancelled };
